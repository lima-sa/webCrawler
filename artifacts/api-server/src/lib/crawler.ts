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

const CRAWLED_SITES_DIR = path.join(os.homedir(), "crawled-sites");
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

const ASSET_EXT = /\.(js|mjs|cjs|css|png|jpg|jpeg|gif|webp|svg|avif|woff|woff2|ttf|otf|eot|wasm|glb|gltf|bin|mp4|webm|ogg|mp3|json|ico|ktx2|basis|exr|hdr|dds|3ds|fbx|obj|mtl)(\?.*)?$/i;
const ASSET_CT = ["javascript", "ecmascript", "css", "image/", "font/", "application/font", "application/wasm", "model/", "application/octet-stream", "application/json"];

function shouldCapture(url: string, ct: string): boolean {
  if (!url || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("chrome-extension:")) return false;
  if (ASSET_EXT.test(url.split("?")[0])) return true;
  return ASSET_CT.some((t) => ct.includes(t));
}

function urlToLocalPath(assetUrl: string, assetsDir: string): string {
  try {
    const u = new URL(assetUrl);
    let pathname = u.pathname.replace(/^\//, "");
    if (!pathname) pathname = "_root";
    const qhash = u.search ? "_" + Buffer.from(u.search).toString("base64url").slice(0, 8) : "";
    return path.join(assetsDir, u.hostname, pathname + qhash);
  } catch { return path.join(assetsDir, "misc", Math.random().toString(36).slice(2)); }
}

// Convert local absolute path to the viewer API URL
function localPathToApiUrl(localAbsPath: string, assetsDir: string, sessionId: string): string {
  const rel = path.relative(assetsDir, localAbsPath).replace(/\\/g, "/");
  return `/api/viewer/site/${sessionId}/assets/${rel}`;
}

// Global map: absolute original URL → local abs path (accumulated across all pages in a crawl)
type AssetMap = Map<string, string>;

async function setupAssetInterception(page: Page, assetsDir: string, globalMap: AssetMap, signal: AbortSignal): Promise<void> {
  page.on("response", async (response: Response) => {
    if (signal.aborted) return;
    try {
      const url = response.url();
      if (!url || url.startsWith("data:") || url.startsWith("blob:")) return;
      const ct = response.headers()["content-type"] || "";
      if (!shouldCapture(url, ct)) return;
      if (globalMap.has(url)) return; // already captured

      const localPath = urlToLocalPath(url, assetsDir);
      if (fs.existsSync(localPath)) { globalMap.set(url, localPath); return; }

      const body = await response.body().catch(() => null);
      if (!body || body.length === 0) return;
      if (body.length > 80 * 1024 * 1024) return; // skip >80MB

      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, body);
      globalMap.set(url, localPath);
    } catch {}
  });
}

// ─── Service Worker generation ─────────────────────────────────────────────────

function generateServiceWorker(sessionId: string, globalMap: AssetMap, assetsDir: string, baseOrigin: string): string {
  // Build exact URL map: originalAbsUrl → localApiUrl
  const exactMap: Record<string, string> = {};
  // Build path map: pathname → localApiUrl (for relative URL resolution)
  const pathMap: Record<string, string> = {};

  for (const [originalUrl, localAbsPath] of globalMap) {
    const apiUrl = localPathToApiUrl(localAbsPath, assetsDir, sessionId);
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

// originalAbsoluteUrl → /api/viewer/site/.../assets/...
const EXACT_MAP = ${exactMapJson};

// pathname (for same-origin relative URLs) → /api/viewer/site/.../assets/...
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
  const swUrl = `/api/viewer/site/${sessionId}/sw.js`;
  const scope = `/api/viewer/site/${sessionId}/`;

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

  /* ── Service Worker registration ──────────────────────────────────────── */
  if (!('serviceWorker' in navigator)) {
    console.warn('[CrawlViewer] Service workers not supported');
    return;
  }
  navigator.serviceWorker.register(${JSON.stringify(swUrl)}, {
    scope: ${JSON.stringify(scope)},
  }).then(function(reg) {
    console.log('[CrawlViewer] SW registered, scope:', reg.scope);
    var sw = reg.installing || reg.waiting;
    if (sw) {
      // First visit: SW just installed — reload so it takes control
      sw.addEventListener('statechange', function() {
        if (this.state === 'activated') {
          console.log('[CrawlViewer] SW activated — reloading for full offline support');
          window.location.reload();
        }
      });
    } else {
      console.log('[CrawlViewer] SW already active — assets served locally');
    }
  }).catch(function(err) {
    console.warn('[CrawlViewer] SW registration failed:', err);
  });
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
  internalPageMap: Map<string, string>
): string {
  const $ = cheerio.load(html);

  function localApiUrl(src: string | undefined): string | null {
    if (!src || src.startsWith("data:") || src.startsWith("blob:")) return null;
    const full = normalizeUrl(src, pageUrl);
    if (!full) return null;
    const localPath = globalMap.get(full);
    if (!localPath) return null;
    return localPathToApiUrl(localPath, assetsDir, sessionId);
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

  // <img src / srcset / data-src>
  $("img").each((_, el) => {
    const u = localApiUrl($(el).attr("src"));
    if (u) $(el).attr("src", u);
    const srcset = $(el).attr("srcset");
    if (srcset) {
      const rw = srcset.split(",").map((part) => {
        const [url, ...rest] = part.trim().split(/\s+/);
        const lu = localApiUrl(url);
        return lu ? [lu, ...rest].join(" ") : part;
      }).join(", ");
      $(el).attr("srcset", rw);
    }
    for (const attr of ["data-src", "data-lazy-src", "data-original"]) {
      const v = $(el).attr(attr);
      if (v) { const u2 = localApiUrl(v); if (u2) $(el).attr(attr, u2); }
    }
  });

  // <source src>
  $("source").each((_, el) => {
    const u = localApiUrl($(el).attr("src"));
    if (u) $(el).attr("src", u);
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
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(screenshotsDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  // Global asset map: accumulated across ALL pages in this session
  const globalAssetMap: AssetMap = new Map();

  const baseOrigin = (() => { try { return new URL(startUrl).origin; } catch { return ""; } })();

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

    addLog(session, "info", `BFS crawl started: ${startUrl} (max depth: ${maxDepth})`, startUrl, 0);

    while (queue.length > 0 && !signal.aborted) {
      const { url: currentUrl, depth } = queue.shift()!;
      if (visited.has(currentUrl)) continue;
      if (depth > maxDepth) continue;
      visited.add(currentUrl);

      addLog(session, "info", `[depth ${depth}/${maxDepth}] → ${currentUrl}`, currentUrl, depth);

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
        await setupAssetInterception(page, assetsDir, globalAssetMap, signal);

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

        // ── 9. BFS enqueue ────────────────────────────────────────────────────
        session.linksFound += liveData.links.length;
        pageEntry.links = liveData.links;
        pageEntry.images = liveData.images;

        if (depth < maxDepth) {
          for (const link of liveData.links) {
            if (!visited.has(link) && isSameDomain(link, startUrl)) {
              queue.push({ url: link, depth: depth + 1 });
            }
          }
        }

        const capturedCount = globalAssetMap.size;
        session.imagesDownloaded += liveData.images.length;
        pageEntry.assetsDownloaded = capturedCount;

        addLog(
          session, "info",
          `Captured: ${liveData.links.length} links, ${liveData.images.length} images, ${capturedCount} assets intercepted`,
          currentUrl, depth
        );

        // ── 10. Rewrite HTML: static asset URLs → local API paths ─────────────
        // This ensures <script>, <link>, <img> etc load from local on first visit
        let finalHtml = rewriteHtmlAssets(html, currentUrl, sessionId, globalAssetMap, assetsDir, internalPageMap);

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

    // ── 12. Generate Service Worker with COMPLETE asset map ───────────────────
    // After all pages crawled, we have the full globalAssetMap — generate sw.js
    const swContent = generateServiceWorker(sessionId, globalAssetMap, assetsDir, baseOrigin);
    const swPath = path.join(outputDir, "sw.js");
    fs.writeFileSync(swPath, swContent, "utf-8");

    const swSize = Math.round(swContent.length / 1024);
    addLog(session, "info", `Service Worker generated: sw.js (${swSize}KB, ${globalAssetMap.size} assets in cache map)`);

    if (signal.aborted) {
      addLog(session, "warn", "Crawl stopped by user");
      session.status = "stopped";
    } else {
      addLog(session, "info", `Crawl complete — ${session.pagesCrawled} pages, ${globalAssetMap.size} total assets saved`);
      addLog(session, "info", "Opening the saved site will run JS/Three.js/WebGL locally via Service Worker");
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
