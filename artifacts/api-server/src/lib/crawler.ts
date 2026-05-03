import { chromium, type Browser, type BrowserContext, type Page, type Response } from "playwright";
import { execSync } from "child_process";
import * as cheerio from "cheerio";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { URL } from "url";
import { logger } from "./logger";

// ─── Nix Chromium ─────────────────────────────────────────────────────────────

function findNixChromiumExecutable(): string | null {
  const candidates = [
    "/nix/store/97i48clxaw4l9g4klvfp3l6xks7zyl3v-playwright-chromium/chrome-linux/chrome",
    "/nix/store/12iaw5ng4xvxxffm381lgxlh1ysh0bl4-playwright-browsers/chromium-1134/chrome-linux/chrome",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const r = execSync("find /nix/store -maxdepth 3 -name 'chrome' -path '*/chrome-linux/chrome' 2>/dev/null | head -1", { encoding: "utf-8", timeout: 8000 }).trim();
    if (r) return r;
  } catch {}
  return null;
}

const NIX_CHROMIUM_EXECUTABLE = findNixChromiumExecutable();

// ─── Types ────────────────────────────────────────────────────────────────────

export type CrawlStatus = "pending" | "running" | "completed" | "stopped" | "error";
export type LogLevel = "info" | "warn" | "error";

export interface LogEntry { time: string; level: LogLevel; message: string; url: string | null; depth: number | null; }
export interface PageEntry {
  url: string; localPath: string; screenshotPath: string | null;
  depth: number; links: string[]; images: string[];
  assetsDownloaded: number; status: "success" | "error" | "skipped"; error: string | null;
}
export interface CrawlSessionData {
  id: string; url: string; depth: number; status: CrawlStatus;
  startedAt: string; completedAt: string | null; outputDir: string;
  pagesCrawled: number; imagesDownloaded: number; linksFound: number;
  error: string | null; log: LogEntry[]; pages: PageEntry[];
}

// ─── Session store (persistent) ───────────────────────────────────────────────

const CRAWLED_SITES_DIR = path.resolve(
  process.env.SITE_CRAWLER_DATA_DIR?.trim() || path.join(os.homedir(), "crawled-sites"),
);
const SESSIONS_INDEX_FILE = path.join(CRAWLED_SITES_DIR, "_sessions_index.json");

const sessions = new Map<string, CrawlSessionData>();
const abortControllers = new Map<string, AbortController>();

function persistSessions() {
  try {
    fs.mkdirSync(CRAWLED_SITES_DIR, { recursive: true });
    fs.writeFileSync(SESSIONS_INDEX_FILE, JSON.stringify(Array.from(sessions.values()), null, 2), "utf-8");
  } catch {}
}

function loadPersistedSessions() {
  try {
    if (!fs.existsSync(SESSIONS_INDEX_FILE)) return;
    const data: CrawlSessionData[] = JSON.parse(fs.readFileSync(SESSIONS_INDEX_FILE, "utf-8"));
    for (const s of data) {
      if (s.status === "running" || s.status === "pending") {
        s.status = "stopped";
        s.completedAt = s.completedAt ?? new Date().toISOString();
      }
      if (typeof s.outputDir === "string") {
        s.outputDir = path.resolve(s.outputDir.trim());
      }
      sessions.set(s.id, s);
    }
  } catch {}
}

loadPersistedSessions();

export function getSession(id: string) { return sessions.get(id); }
export function getAllSessions(): CrawlSessionData[] {
  return Array.from(sessions.values()).sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
}
export function stopSession(id: string): CrawlSessionData | null {
  const s = sessions.get(id);
  if (!s) return null;
  abortControllers.get(id)?.abort();
  if (s.status === "running") { s.status = "stopped"; s.completedAt = new Date().toISOString(); }
  persistSessions();
  return s;
}
export function createSession(id: string, url: string, depth: number, outputDir: string): CrawlSessionData {
  const s: CrawlSessionData = { id, url, depth, status: "pending", startedAt: new Date().toISOString(), completedAt: null, outputDir, pagesCrawled: 0, imagesDownloaded: 0, linksFound: 0, error: null, log: [], pages: [] };
  sessions.set(id, s);
  persistSessions();
  return s;
}

// ─── Logging ──────────────────────────────────────────────────────────────────

function addLog(session: CrawlSessionData, level: LogLevel, message: string, url?: string, depth?: number) {
  const entry: LogEntry = { time: new Date().toISOString(), level, message, url: url ?? null, depth: depth ?? null };
  session.log.push(entry);
  level === "error"
    ? logger.error({ sessionId: session.id, message, url }, "crawler log")
    : logger.info({ sessionId: session.id, message, url }, "crawler log");
}

// ─── URL utilities ─────────────────────────────────────────────────────────────

function sanitizeFilename(url: string): string {
  try {
    const u = new URL(url);
    let p = u.pathname;
    if (!p || p === "/") p = "index";
    p = p.replace(/^\//, "").replace(/\//g, "_").replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!p) p = "index";
    if (p.length > 80) p = p.slice(0, 80);
    return p;
  } catch { return "page_" + Math.random().toString(36).slice(2); }
}

function normalizeUrl(rawUrl: string, baseUrl: string): string | null {
  try {
    if (!rawUrl || rawUrl.startsWith("data:") || rawUrl.startsWith("javascript:") || rawUrl.startsWith("mailto:") || rawUrl.startsWith("blob:")) return null;
    const u = new URL(rawUrl, baseUrl);
    u.hash = "";
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch { return null; }
}

function isSameDomain(url: string, base: string): boolean {
  try { return new URL(url).hostname === new URL(base).hostname; } catch { return false; }
}

// ─── Asset interception ────────────────────────────────────────────────────────

const ASSET_EXT = /\.(js|mjs|cjs|css|png|jpg|jpeg|gif|webp|svg|avif|woff|woff2|ttf|otf|eot|wasm|glb|gltf|bin|mp4|webm|ogg|mp3|json|webmanifest|ico|ktx2|basis|exr|hdr|dds|3ds|fbx|obj|mtl)(\?.*)?$/i;
const ASSET_CT = ["javascript", "ecmascript", "css", "image/", "font/", "application/font", "application/wasm", "model/", "application/octet-stream", "application/json", "application/manifest+json"];

function shouldCapture(url: string, ct: string): boolean {
  if (!url || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("chrome-extension:")) return false;
  if (ASSET_EXT.test(url.split("?")[0])) return true;
  return ASSET_CT.some((t) => ct.includes(t));
}

// Derive a file extension from a Content-Type header value
function contentTypeToExt(ct: string): string {
  if (!ct) return "";
  if (ct.includes("javascript") || ct.includes("ecmascript")) return ".js";
  if (ct.includes("css"))    return ".css";
  if (ct.includes("json") && !ct.includes("ld+json")) return ".json";
  if (ct.includes("html"))   return ".html";
  if (ct.includes("webp"))   return ".webp";
  if (ct.includes("png"))    return ".png";
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("gif"))    return ".gif";
  if (ct.includes("svg"))    return ".svg";
  if (ct.includes("woff2"))  return ".woff2";
  if (ct.includes("woff"))   return ".woff";
  if (ct.includes("ttf"))    return ".ttf";
  if (ct.includes("wasm"))   return ".wasm";
  if (ct.includes("mp4"))    return ".mp4";
  if (ct.includes("webm"))   return ".webm";
  if (ct.includes("ogg"))    return ".ogg";
  if (ct.includes("mp3") || ct.includes("mpeg")) return ".mp3";
  return "";
}

function urlToLocalPath(assetUrl: string, storageRoot: string, contentType = ""): string {
  try {
    const u = new URL(assetUrl);
    let pathname = u.pathname.replace(/^\//, "");
    if (!pathname) pathname = "_root";

    if (u.search) {
      // Insert query hash BEFORE the extension so MIME type stays correct.
      // e.g. "image.jpg?v=2" → "image_4f5a8b2c.jpg"  (NOT "image.jpg_4f5a8b2c")
      const qhash = "_" + Buffer.from(u.search).toString("base64url").slice(0, 8);
      const ext = path.extname(pathname);           // ".jpg", ".css", "" …
      const base = ext ? pathname.slice(0, -ext.length) : pathname;
      pathname = base + qhash + ext;
    }

    let localPath = path.join(storageRoot, u.hostname, pathname);
    // Add extension from Content-Type when the URL path has none (e.g. /gtag/js?id=…)
    if (contentType && !path.extname(localPath)) {
      const ext = contentTypeToExt(contentType);
      if (ext) localPath = localPath + ext;
    }
    return localPath;
  } catch { return path.join(storageRoot, "misc", Math.random().toString(36).slice(2)); }
}

const IMAGE_CT_RE = /^image\//i;
const IMAGE_URL_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|ktx2)(\?|#|$)/i;

function isCapturedImage(url: string, contentType: string): boolean {
  if (IMAGE_CT_RE.test(contentType)) return true;
  try {
    return IMAGE_URL_EXT_RE.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// Convert local absolute path to the viewer API URL (/assets/… or /images/…)
function localPathToApiUrl(localAbsPath: string, assetsDir: string, imagesDir: string, sessionId: string): string {
  const abs = path.resolve(localAbsPath);
  const imgRoot = path.resolve(imagesDir);
  const astRoot = path.resolve(assetsDir);
  const relImg = path.relative(imgRoot, abs);
  if (relImg !== "" && !relImg.startsWith("..") && !path.isAbsolute(relImg)) {
    return `/api/viewer/site/${sessionId}/images/${relImg.replace(/\\/g, "/")}`;
  }
  const relAst = path.relative(astRoot, abs);
  return `/api/viewer/site/${sessionId}/assets/${relAst.replace(/\\/g, "/")}`;
}

// Global map: absolute original URL → local abs path (accumulated across all pages in a crawl)
type AssetMap = Map<string, string>;

async function setupAssetInterception(
  page: Page,
  assetsDir: string,
  imagesDir: string,
  globalMap: AssetMap,
  signal: AbortSignal,
  onImageCaptured?: () => void,
): Promise<void> {
  page.on("response", async (response: Response) => {
    if (signal.aborted) return;
    try {
      const url = response.url();
      if (!url || url.startsWith("data:") || url.startsWith("blob:")) return;
      const ct = response.headers()["content-type"] || "";
      if (!shouldCapture(url, ct)) return;

      // Collect the full redirect chain for this response so that proxy URLs
      // (like /_ipx/..., /_next/image?url=..., Imgix, Cloudinary, etc.) are
      // also stored in globalMap and will be rewritten in HTML/CSS/JS.
      const redirectChain: string[] = [];
      try {
        let req = response.request().redirectedFrom();
        while (req) {
          const u = req.url();
          if (u && !u.startsWith("data:") && !u.startsWith("blob:")) {
            redirectChain.push(u);
          }
          req = req.redirectedFrom();
        }
      } catch {}

      // If the final URL is already mapped, also register any redirect sources
      if (globalMap.has(url)) {
        const existingPath = globalMap.get(url)!;
        for (const origUrl of redirectChain) {
          if (!globalMap.has(origUrl)) globalMap.set(origUrl, existingPath);
        }
        return;
      }

      // Compute local path — raster/vector images → images/; other captured assets → assets/
      const storageRoot = isCapturedImage(url, ct) ? imagesDir : assetsDir;
      const localPath = urlToLocalPath(url, storageRoot, ct);

      if (fs.existsSync(localPath)) {
        globalMap.set(url, localPath);
        for (const origUrl of redirectChain) {
          if (!globalMap.has(origUrl)) globalMap.set(origUrl, localPath);
        }
        return;
      }

      const body = await response.body().catch(() => null);
      if (!body || body.length === 0) return;
      if (body.length > 80 * 1024 * 1024) return; // skip >80MB

      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, body);
      globalMap.set(url, localPath);
      // Map all redirect-chain URLs (/_ipx/..., /_next/image?..., etc.) to the same file
      for (const origUrl of redirectChain) {
        if (!globalMap.has(origUrl)) globalMap.set(origUrl, localPath);
      }
      // Real-time image counter: fire callback when a new image asset is captured
      if (onImageCaptured && isCapturedImage(url, ct)) onImageCaptured();
    } catch {}
  });
}

// ─── Post-crawl URL rewriting (CSS / JS / text files) ─────────────────────────

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Rewrite url(...) references in a CSS file to local API paths.
// Handles both relative and absolute URLs by resolving against the CSS file's original URL.
function rewriteCssUrls(
  css: string,
  cssOriginalUrl: string,
  globalMap: AssetMap,
  assetsDir: string,
  imagesDir: string,
  sessionId: string,
): string {
  return css.replace(/url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g, (match, quote, rawUrl) => {
    if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:")) return match;
    // Resolve relative URL against the CSS file's original origin
    const full = normalizeUrl(rawUrl, cssOriginalUrl);
    if (!full) return match;
    const localPath = globalMap.get(full);
    if (!localPath) return match;
    const apiUrl = localPathToApiUrl(localPath, assetsDir, imagesDir, sessionId);
    return `url('${apiUrl}')`;
  });
}

const BINARY_EXTS = /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|wasm|glb|gltf|bin|mp4|webm|ogg|mp3|ktx2?|basis|exr|hdr|dds|3ds|fbx|obj|pdf|zip)$/i;

// Rewrite all captured URLs found as string literals inside a text (JS/CSS/JSON) file.
// Uses a single combined regex pass — O(fileSize) regardless of how many URLs exist.
function rewriteTextUrls(
  text: string,
  globalMap: AssetMap,
  assetsDir: string,
  imagesDir: string,
  sessionId: string,
): string {
  const entries: [string, string][] = [];
  for (const [originalUrl, localAbsPath] of globalMap) {
    if (!fs.existsSync(localAbsPath)) continue;
    const apiUrl = localPathToApiUrl(localAbsPath, assetsDir, imagesDir, sessionId);
    entries.push([originalUrl, apiUrl]);
  }
  if (entries.length === 0) return text;

  // Sort longest-first so more-specific URLs are matched before prefix URLs
  entries.sort((a, b) => b[0].length - a[0].length);

  const lookupMap = new Map(entries);
  const pattern = new RegExp(entries.map(([u]) => escapeRegex(u)).join("|"), "g");
  return text.replace(pattern, (match) => lookupMap.get(match) ?? match);
}

// Run after all pages are crawled: rewrite saved CSS/JS asset files in-place.
// This makes the site work via direct local server requests, no SW required for known assets.
function rewriteSavedAssets(
  globalMap: AssetMap,
  assetsDir: string,
  imagesDir: string,
  sessionId: string,
  log: (msg: string) => void,
): void {
  let cssCount = 0, textCount = 0, skipped = 0;

  for (const [originalUrl, localAbsPath] of globalMap) {
    if (!fs.existsSync(localAbsPath)) { skipped++; continue; }
    // Skip binary formats — safe to check by extension
    if (BINARY_EXTS.test(localAbsPath)) { skipped++; continue; }

    const isCss = localAbsPath.endsWith(".css");

    try {
      const original = fs.readFileSync(localAbsPath, "utf-8");
      let rewritten: string;

      if (isCss) {
        // CSS: rewrite url() (handles relative + absolute) then also replace any remaining absolute URLs
        rewritten = rewriteCssUrls(original, originalUrl, globalMap, assetsDir, imagesDir, sessionId);
        rewritten = rewriteTextUrls(rewritten, globalMap, assetsDir, imagesDir, sessionId);
        if (rewritten !== original) cssCount++;
      } else {
        // JS / JSON / other text: replace absolute URL string literals
        rewritten = rewriteTextUrls(original, globalMap, assetsDir, imagesDir, sessionId);
        if (rewritten !== original) textCount++;
      }

      if (rewritten !== original) {
        fs.writeFileSync(localAbsPath, rewritten, "utf-8");
      }
    } catch {
      // Non-UTF-8 or I/O error — treat as binary, skip
      skipped++;
    }
  }

  log(`URL rewriting complete: ${cssCount} CSS + ${textCount} JS/text files rewritten to local paths (${skipped} binary/skipped)`);
}

// ─── Service Worker generation ─────────────────────────────────────────────────

function generateServiceWorker(
  sessionId: string,
  globalMap: AssetMap,
  assetsDir: string,
  imagesDir: string,
  baseOrigin: string,
): string {
  // Build exact URL map: originalAbsUrl → localApiUrl
  const exactMap: Record<string, string> = {};
  // Build path map: pathname → localApiUrl (for relative URL resolution)
  const pathMap: Record<string, string> = {};

  for (const [originalUrl, localAbsPath] of globalMap) {
    const apiUrl = localPathToApiUrl(localAbsPath, assetsDir, imagesDir, sessionId);
    exactMap[originalUrl] = apiUrl;
    try {
      const pathname = new URL(originalUrl).pathname;
      // Only use path map for same-origin (target site) assets
      if (new URL(originalUrl).origin === baseOrigin) {
        pathMap[pathname] = apiUrl;
      }
    } catch {}
  }

  const exactMapJson = JSON.stringify(exactMap, null, 2);
  const pathMapJson = JSON.stringify(pathMap, null, 2);

  return `/* SCRAPE_TERM Service Worker — session ${sessionId} */
'use strict';

const SESSION_ID = ${JSON.stringify(sessionId)};
const BASE_ORIGIN = ${JSON.stringify(baseOrigin)};

// originalAbsoluteUrl → /api/viewer/site/.../assets/... or .../images/...
const EXACT_MAP = ${exactMapJson};

// pathname (for same-origin relative URLs) → local viewer URL
const PATH_MAP = ${pathMapJson};

self.addEventListener('install', () => {
  console.log('[SW] Installing — session ' + SESSION_ID);
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  console.log('[SW] Active — intercepting all fetches for session ' + SESSION_ID);
  event.waitUntil(clients.claim());
});

self.addEventListener('fetch', (event) => {
  const requestUrl = event.request.url;
  
  // Skip our own viewer API requests (avoid infinite loop)
  if (requestUrl.includes('/api/viewer/site/')) return;

  // 1. Exact original URL match
  const exactLocal = EXACT_MAP[requestUrl];
  if (exactLocal) {
    event.respondWith(serveLocal(exactLocal, requestUrl));
    return;
  }

  // 2. Path-based match (handles relative fetches from the saved page)
  try {
    const parsedUrl = new URL(requestUrl);
    const pathLocal = PATH_MAP[parsedUrl.pathname];
    if (pathLocal) {
      event.respondWith(serveLocal(pathLocal, requestUrl));
      return;
    }
  } catch {}

  // 3. Not in archive — pass through to network
});

async function serveLocal(localApiUrl, originalUrl) {
  try {
    const response = await fetch(localApiUrl, {
      credentials: 'omit',
      cache: 'no-cache',
    });
    if (!response.ok) throw new Error('Local fetch failed: ' + response.status);

    // Clone and return with correct CORS headers so the page JS can use it
    const headers = new Headers(response.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (err) {
    console.warn('[SW] Failed to serve local: ' + originalUrl, err);
    // Fallback: try original URL from network
    return fetch(originalUrl).catch(() =>
      new Response('Asset unavailable offline: ' + originalUrl, { status: 503 })
    );
  }
}
`;
}

// ─── SW registration injection ─────────────────────────────────────────────────

function injectSwRegistration(html: string, sessionId: string): string {
  const script = `<script>
(function() {
  /* ── Parent-frame isolation guard ───────────────────────────────────────
     When this page is embedded in an iframe (SCRAPE_TERM viewer), prevent
     the site's JS from navigating the parent frame via window.top / window.parent.
     We shadow those properties so any access returns window.self instead.
  ──────────────────────────────────────────────────────────────────────── */
  try {
    if (window !== window.top) {
      // Shadow window.top and window.parent with the current frame
      Object.defineProperty(window, 'top', { get: function() { return window.self; }, configurable: true });
      Object.defineProperty(window, 'parent', { get: function() { return window.self; }, configurable: true });
    }
  } catch(e) { /* ignore — already non-configurable in strict sandbox */ }

  /* ── Service Worker disabled for compatibility ────────────────────────── */
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then(function(regs) {
      regs.forEach(function(r) {
        var scope = String(r.scope || '');
        if (scope.indexOf('/api/viewer/site/') !== -1) r.unregister();
      });
      console.log('[CrawlViewer] SW disabled for viewer');
    }).catch(function() {});
  }
})();
</script>`;

  // Inject right before </head>
  if (html.includes("</head>")) {
    return html.replace("</head>", `${script}\n</head>`);
  }
  // Fallback: inject at top of <body>
  if (html.includes("<body")) {
    return html.replace(/(<body[^>]*>)/i, `$1\n${script}`);
  }
  return script + "\n" + html;
}

// ─── HTML rewriting (static assets → local API paths) ─────────────────────────

function rewriteHtmlAssets(
  html: string,
  pageUrl: string,
  sessionId: string,
  globalMap: AssetMap,
  assetsDir: string,
  imagesDir: string,
  internalPageMap: Map<string, string>,
): string {
  const $ = cheerio.load(html);

  function localApiUrl(src: string | undefined): string | null {
    if (!src || src.startsWith("data:") || src.startsWith("blob:")) return null;
    const full = normalizeUrl(src, pageUrl);
    if (!full) return null;
    const localPath = globalMap.get(full);
    if (!localPath) return null;
    return localPathToApiUrl(localPath, assetsDir, imagesDir, sessionId);
  }

  // <script src>
  $("script[src]").each((_, el) => {
    const u = localApiUrl($(el).attr("src"));
    if (u) $(el).attr("src", u);
  });

  // <link href>
  $("link[href]").each((_, el) => {
    const u = localApiUrl($(el).attr("href"));
    if (u) $(el).attr("href", u);
  });

  // Rewrite srcset value: keep non-captured entries unchanged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function rewriteSrcset(el: any): void {
    const srcset = $(el).attr("srcset");
    if (!srcset) return;
    const rw = srcset.split(",").map((part) => {
      const [url, ...rest] = part.trim().split(/\s+/);
      const lu = localApiUrl(url);
      return lu ? [lu, ...rest].join(" ") : part.trim();
    }).filter(Boolean) as string[];
    if (rw.length > 0) $(el).attr("srcset", rw.join(", "));
  }

  // <img src / srcset / data-src>
  $("img").each((_, el) => {
    const u = localApiUrl($(el).attr("src"));
    if (u) $(el).attr("src", u);
    rewriteSrcset(el);
    for (const attr of ["data-src", "data-lazy-src", "data-original", "data-srcset"]) {
      const v = $(el).attr(attr);
      if (v) {
        if (attr === "data-srcset") {
          // treat like srcset
          const rw = v.split(",").map((part) => {
            const [url2, ...rest] = part.trim().split(/\s+/);
            const lu = localApiUrl(url2);
            return lu ? [lu, ...rest].join(" ") : part.trim();
          }).filter(Boolean) as string[];
          if (rw.length > 0) $(el).attr(attr, rw.join(", "));
        } else {
          const u2 = localApiUrl(v); if (u2) $(el).attr(attr, u2);
        }
      }
    }
  });

  // <source src / srcset> (inside <picture> or <video>)
  $("source").each((_, el) => {
    const u = localApiUrl($(el).attr("src"));
    if (u) $(el).attr("src", u);
    rewriteSrcset(el);
  });

  // <video src / poster>
  $("video").each((_, el) => {
    const u = localApiUrl($(el).attr("src")); if (u) $(el).attr("src", u);
    const p = localApiUrl($(el).attr("poster")); if (p) $(el).attr("poster", p);
  });

  // inline style url()
  $("[style]").each((_, el) => {
    let style = $(el).attr("style") || "";
    style = style.replace(/url\(['"]?([^'")\s]+)['"]?\)/g, (m, raw) => {
      const u = localApiUrl(raw); return u ? `url('${u}')` : m;
    });
    $(el).attr("style", style);
  });

  // <style> tag url()
  $("style").each((_, el) => {
    let css = $(el).html() || "";
    css = css.replace(/url\(['"]?([^'")\s]+)['"]?\)/g, (m, raw) => {
      const u = localApiUrl(raw); return u ? `url('${u}')` : m;
    });
    $(el).html(css);
  });

  // <a href> → internal pages
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    const full = normalizeUrl(href, pageUrl);
    if (full && isSameDomain(full, pageUrl) && internalPageMap.has(full)) {
      $(el).attr("href", `/api/viewer/site/${sessionId}/${internalPageMap.get(full)!}`);
    }
  });

  return $.html();
}

// ─── SPA wait ─────────────────────────────────────────────────────────────────

async function waitForSpa(page: Page, extraDelay: number): Promise<void> {
  try { await page.waitForLoadState("networkidle", { timeout: 25000 }); } catch {}
  try {
    await page.waitForFunction(() =>
      new Promise<boolean>((resolve) => {
        let t: ReturnType<typeof setTimeout>;
        const obs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(() => { obs.disconnect(); resolve(true); }, 600); });
        obs.observe(document.body, { childList: true, subtree: true, attributes: true });
        t = setTimeout(() => { obs.disconnect(); resolve(true); }, 2500);
      }), { timeout: 12000 }
    );
  } catch {}
  await page.waitForTimeout(extraDelay);
}

// ─── Live DOM extraction ───────────────────────────────────────────────────────

interface LiveData { links: string[]; images: string[]; hasCanvas: boolean; hasWebGL: boolean; }

async function extractLiveData(page: Page, pageUrl: string, baseUrl: string): Promise<LiveData> {
  return page.evaluate(({ pageUrl, baseUrl }) => {
    function resolve(href: string): string | null {
      try {
        if (!href || href.startsWith("data:") || href.startsWith("javascript:") || href.startsWith("blob:")) return null;
        const u = new URL(href, pageUrl);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        u.hash = "";
        return u.href;
      } catch { return null; }
    }
    function sameDomain(url: string): boolean {
      try { return new URL(url).hostname === new URL(baseUrl).hostname; } catch { return false; }
    }

    const linkSet = new Set<string>();

    document.querySelectorAll("a[href]").forEach((el: any) => {
      const full = resolve(el.href || el.getAttribute("href") || "");
      if (full && sameDomain(full)) linkSet.add(full);
    });

    // Next.js router / build manifest
    try {
      const nd = (window as any).__NEXT_DATA__;
      if (nd) {
        const manifest = (window as any).__BUILD_MANIFEST || nd.buildManifest;
        if (manifest?.pages) {
          Object.keys(manifest.pages).forEach((route) => {
            if (route.startsWith("/_") || route.includes("[")) return;
            const full = resolve(route);
            if (full && sameDomain(full)) linkSet.add(full);
          });
        }
      }
    } catch {}

    // Nuxt routes
    try {
      const nr = (window as any).__nuxt_routes__ || (window as any).$nuxt?.$router?.options?.routes;
      if (nr) nr.forEach((r: any) => {
        const full = resolve(r.path || r);
        if (full && sameDomain(full)) linkSet.add(full);
      });
    } catch {}

    const images: string[] = [];
    document.querySelectorAll("img").forEach((img: any) => {
      const full = resolve(img.src || "");
      if (full) images.push(full);
    });

    const hasCanvas = document.querySelectorAll("canvas").length > 0;
    let hasWebGL = false;
    document.querySelectorAll("canvas").forEach((c: any) => {
      try { if (c.getContext("webgl") || c.getContext("webgl2")) hasWebGL = true; } catch {}
    });

    return { links: [...linkSet], images: [...new Set(images)], hasCanvas, hasWebGL };
  }, { pageUrl, baseUrl });
}

function extractLinksFromHtml(html: string, pageUrl: string, baseUrl: string): string[] {
  const $ = cheerio.load(html);
  const links = new Set<string>();

  function collect(raw: string | undefined): void {
    if (!raw) return;
    const full = normalizeUrl(raw.trim(), pageUrl);
    if (!full) return;
    if (!isSameDomain(full, baseUrl)) return;
    links.add(full);
  }

  // Standard links
  $("[href]").each((_, el) => collect($(el).attr("href")));

  // Common custom attributes used by JS/animation-heavy sites
  for (const attr of ["data-href", "data-url", "data-link", "data-to"]) {
    $(`[${attr}]`).each((_, el) => collect($(el).attr(attr)));
  }

  return [...links];
}

// ─── Scroll to trigger lazy load ──────────────────────────────────────────────

async function scrollAndWait(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
    let cur = 0;
    const t = setInterval(() => {
      window.scrollBy(0, 400);
      cur += 400;
      if (cur >= h) { clearInterval(t); window.scrollTo(0, 0); resolve(); }
    }, 60);
  })).catch(() => {});
  await page.waitForTimeout(1000);
}

// ─── Main crawl ────────────────────────────────────────────────────────────────

export async function startCrawl(sessionId: string, startUrl: string, maxDepth: number, outputDir: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;

  const ctrl = new AbortController();
  abortControllers.set(sessionId, ctrl);
  const { signal } = ctrl;

  const screenshotsDir = path.join(outputDir, "screenshots");
  const assetsDir = path.join(outputDir, "assets");
  const imagesDir = path.join(outputDir, "images");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(screenshotsDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(imagesDir, { recursive: true });

  // Global asset map: accumulated across ALL pages in this session
  const globalAssetMap: AssetMap = new Map();

  const baseOrigin = (() => { try { return new URL(startUrl).origin; } catch { return ""; } })();

  // lusion.co (any subdomain): single-page capture only — stable WebGL/animations like pre–multi-page crawl.
  const startHost = (() => {
    try {
      return new URL(startUrl).hostname.toLowerCase();
    } catch {
      return "";
    }
  })();
  const isLusionSite =
    startHost === "lusion.co" || startHost.endsWith(".lusion.co");
  const crawlMaxDepth = isLusionSite ? 0 : maxDepth;
  if (isLusionSite) {
    addLog(
      session,
      "info",
      `lusion.co: single-page mode (internal links skipped; requested depth ${maxDepth})`,
      startUrl,
      0,
    );
  }

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  try {
    addLog(session, "info", "Launching Chromium headless browser...");
    const launchOpts: Parameters<typeof chromium.launch>[0] = {
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--no-first-run"],
    };
    if (NIX_CHROMIUM_EXECUTABLE) {
      addLog(session, "info", `Using Chromium: ${NIX_CHROMIUM_EXECUTABLE}`);
      launchOpts.executablePath = NIX_CHROMIUM_EXECUTABLE;
    }
    browser = await chromium.launch(launchOpts);

    context = await browser.newContext({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      viewport: { width: 1440, height: 900 },
      javaScriptEnabled: true,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
    });

    const visited = new Set<string>();
    const internalPageMap = new Map<string, string>(); // url → htmlFilename
    const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];

    addLog(session, "info", `BFS crawl started: ${startUrl} (max depth: ${crawlMaxDepth})`, startUrl, 0);

    while (queue.length > 0 && !signal.aborted) {
      const { url: currentUrl, depth } = queue.shift()!;
      if (visited.has(currentUrl)) continue;
      if (depth > crawlMaxDepth) continue;
      visited.add(currentUrl);

      addLog(session, "info", `[depth ${depth}/${crawlMaxDepth}] → ${currentUrl}`, currentUrl, depth);

      const pageSlug = sanitizeFilename(currentUrl);
      const htmlFilename = (pageSlug === "index" || !pageSlug) ? "index.html" : `${pageSlug}.html`;
      internalPageMap.set(currentUrl, htmlFilename);

      const pageEntry: PageEntry = {
        url: currentUrl, localPath: "", screenshotPath: null,
        depth, links: [], images: [], assetsDownloaded: 0,
        status: "success", error: null,
      };

      try {
        const page = await context.newPage();
        page.setDefaultTimeout(45000);

        // ── 1. Hook asset interception BEFORE navigation ───────────────────────
        await setupAssetInterception(page, assetsDir, imagesDir, globalAssetMap, signal,
          () => { session.imagesDownloaded++; });

        // ── 2. Navigate ───────────────────────────────────────────────────────
        addLog(session, "info", "Loading page...", currentUrl, depth);
        try {
          await page.goto(currentUrl, { waitUntil: "domcontentloaded", timeout: 35000 });
        } catch (e: any) {
          addLog(session, "warn", `Navigation partial: ${e.message}`, currentUrl, depth);
        }

        // ── 3. Detect SPA / WebGL ─────────────────────────────────────────────
        const isSpa: boolean = await page.evaluate(() =>
          typeof (window as any).THREE !== "undefined" ||
          typeof (window as any).React !== "undefined" ||
          typeof (window as any).__nuxt !== "undefined" ||
          typeof (window as any).__NEXT_DATA__ !== "undefined" ||
          document.querySelector("canvas") !== null ||
          document.querySelector("#__nuxt") !== null ||
          document.querySelector("#__next") !== null
        ).catch(() => false);

        const extraDelay = isSpa ? 5000 : 1500;
        if (isSpa) addLog(session, "info", `SPA/canvas detected — ${extraDelay}ms stabilization`, currentUrl, depth);

        // ── 4. Wait for hydration + networkidle ───────────────────────────────
        addLog(session, "info", "Waiting for full JS execution & networkidle...", currentUrl, depth);
        await waitForSpa(page, extraDelay);

        // ── 5. Scroll to trigger lazy-loaded assets ───────────────────────────
        await scrollAndWait(page);

        // ── 6. Full-page screenshot (preserves WebGL visual as reference) ─────
        const screenshotFilename = `${pageSlug || "index"}.jpg`;
        const screenshotAbsPath = path.join(screenshotsDir, screenshotFilename);
        try {
          await page.screenshot({ path: screenshotAbsPath, type: "jpeg", quality: 90, fullPage: false });
          pageEntry.screenshotPath = path.relative(outputDir, screenshotAbsPath).replace(/\\/g, "/");
          addLog(session, "info", `Screenshot saved: ${screenshotFilename}`, currentUrl, depth);
        } catch (e: any) {
          addLog(session, "warn", `Screenshot failed: ${e.message}`, currentUrl, depth);
        }

        // ── 7. Extract live DOM: links, images, routes ────────────────────────
        let liveData: LiveData = { links: [], images: [], hasCanvas: false, hasWebGL: false };
        try { liveData = await extractLiveData(page, currentUrl, startUrl); } catch {}

        if (liveData.hasWebGL) addLog(session, "info", "WebGL/3D detected", currentUrl, depth);

        // ── 8. Get final rendered HTML from browser ───────────────────────────
        const html = await page.content();
        await page.close();

        // Some highly-animated sites keep internal routes in attributes/templates
        // that are not always exposed through live anchor traversal.
        const htmlLinks = extractLinksFromHtml(html, currentUrl, startUrl);
        const mergedLinks = [...new Set([...liveData.links, ...htmlLinks])];

        // ── 9. BFS enqueue ────────────────────────────────────────────────────
        session.linksFound += mergedLinks.length;
        pageEntry.links = mergedLinks;
        pageEntry.images = liveData.images;

        if (!isLusionSite && depth < crawlMaxDepth) {
          for (const link of mergedLinks) {
            if (!visited.has(link) && isSameDomain(link, startUrl)) {
              queue.push({ url: link, depth: depth + 1 });
            }
          }
        }

        const capturedCount = globalAssetMap.size;
        // Count actual captured image files from globalAssetMap (covers CSS backgrounds, Canvas textures etc.)
        const IMAGE_EXTS = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|ktx2|exr|hdr|dds|basis)(\?|$)/i;
        session.imagesDownloaded = [...globalAssetMap.keys()].filter(k => IMAGE_EXTS.test(k)).length;
        pageEntry.assetsDownloaded = capturedCount;

        addLog(
          session, "info",
          `Captured: ${mergedLinks.length} links, ${session.imagesDownloaded} images, ${capturedCount} total assets intercepted`,
          currentUrl, depth
        );

        // ── 10. Rewrite HTML: static asset URLs → local API paths ─────────────
        // This ensures <script>, <link>, <img> etc load from local on first visit
        let finalHtml = rewriteHtmlAssets(html, currentUrl, sessionId, globalAssetMap, assetsDir, imagesDir, internalPageMap);

        // ── 11. Inject Service Worker registration ────────────────────────────
        // SW intercepts ALL runtime fetch() calls (Three.js textures, API calls, etc.)
        // and serves them from locally saved files — WebGL scene actually runs offline
        finalHtml = injectSwRegistration(finalHtml, sessionId);

        const htmlPath = path.join(outputDir, htmlFilename);
        fs.writeFileSync(htmlPath, finalHtml, "utf-8");
        pageEntry.localPath = htmlFilename;
        session.pagesCrawled++;

        addLog(session, "info", `Saved: ${htmlFilename} (${Math.round(finalHtml.length / 1024)}KB, ${capturedCount} assets)`, currentUrl, depth);
      } catch (err: any) {
        pageEntry.status = "error";
        pageEntry.error = err.message;
        addLog(session, "error", `Failed: ${err.message}`, currentUrl, depth);
      }

      session.pages.push(pageEntry);
      fs.writeFileSync(
        path.join(outputDir, "links.json"),
        JSON.stringify({ sessionId, baseUrl: startUrl, crawledAt: new Date().toISOString(), pages: session.pages }, null, 2),
        "utf-8"
      );
    }

    // ── 12. Generate Service Worker with COMPLETE asset map (safety-net fallback) ─
    // After all pages crawled, we have the full globalAssetMap — generate sw.js.
    // SW now acts as a secondary fallback for any dynamically-constructed URLs
    // that were not statically rewritten in step 13.
    const swContent = generateServiceWorker(sessionId, globalAssetMap, assetsDir, imagesDir, baseOrigin);
    const swPath = path.join(outputDir, "sw.js");
    fs.writeFileSync(swPath, swContent, "utf-8");

    const swSize = Math.round(swContent.length / 1024);
    addLog(session, "info", `Service Worker (fallback) generated: sw.js (${swSize}KB, ${globalAssetMap.size} assets)`);

    // ── 13. Rewrite URL strings in ALL saved CSS/JS files → local API paths ──
    // Primary mechanism: asset files now reference each other via /api/viewer/...
    // paths directly — no SW required for any URL that was statically captured.
    if (!signal.aborted) {
      addLog(session, "info", `Rewriting URLs in ${globalAssetMap.size} saved CSS/JS files to local paths...`);
      rewriteSavedAssets(globalAssetMap, assetsDir, imagesDir, sessionId, (msg) =>
        addLog(session, "info", msg)
      );
    }

    if (signal.aborted) {
      addLog(session, "warn", "Crawl stopped by user");
      session.status = "stopped";
    } else {
      addLog(session, "info", `Crawl complete — ${session.pagesCrawled} pages, ${globalAssetMap.size} total assets saved`);
      addLog(session, "info", "CSS/JS assets rewritten to local paths; SW provides fallback for dynamic URLs");
      session.status = "completed";
    }
  } catch (err: any) {
    addLog(session, "error", `Crawl failed: ${err.message}`);
    session.status = "error";
    session.error = err.message;
  } finally {
    try { await context?.close(); await browser?.close(); } catch {}
    session.completedAt = new Date().toISOString();
    abortControllers.delete(sessionId);
    persistSessions();
  }
}
