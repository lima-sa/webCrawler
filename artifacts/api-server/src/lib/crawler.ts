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
    "/nix/store/0n9rl5l9syy808xi9bk4f6dhnfrvhkww-playwright-browsers-chromium/chromium-1080/chrome-linux/chrome",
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

// ─── Session store ─────────────────────────────────────────────────────────────

const CRAWLED_SITES_DIR = path.join(os.homedir(), "crawled-sites");
const SESSIONS_INDEX_FILE = path.join(CRAWLED_SITES_DIR, "_sessions_index.json");

const sessions = new Map<string, CrawlSessionData>();
const abortControllers = new Map<string, AbortController>();

function persistSessions() {
  try {
    fs.mkdirSync(CRAWLED_SITES_DIR, { recursive: true });
    const data = Array.from(sessions.values());
    fs.writeFileSync(SESSIONS_INDEX_FILE, JSON.stringify(data, null, 2), "utf-8");
  } catch {}
}

function loadPersistedSessions() {
  try {
    if (!fs.existsSync(SESSIONS_INDEX_FILE)) return;
    const data: CrawlSessionData[] = JSON.parse(fs.readFileSync(SESSIONS_INDEX_FILE, "utf-8"));
    for (const s of data) {
      // Mark any previously-running sessions as stopped (server was restarted)
      if (s.status === "running" || s.status === "pending") {
        s.status = "stopped";
        s.completedAt = s.completedAt ?? new Date().toISOString();
      }
      sessions.set(s.id, s);
    }
  } catch {}
}

// Load persisted sessions on module init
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
    ? logger.error({ sessionId: session.id, message, url, depth }, "crawler log")
    : logger.info({ sessionId: session.id, message, url, depth }, "crawler log");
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

const ASSET_EXT = /\.(js|mjs|cjs|css|png|jpg|jpeg|gif|webp|svg|avif|woff|woff2|ttf|otf|eot|wasm|glb|gltf|bin|mp4|webm|ogg|mp3|json|ico)(\?.*)?$/i;
const ASSET_CT = ["javascript", "ecmascript", "css", "image/", "font/", "application/font", "application/wasm", "model/gltf", "application/octet-stream"];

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
    // include query hash for uniqueness if needed
    const qhash = u.search ? "_" + Buffer.from(u.search).toString("base64").slice(0, 8) : "";
    return path.join(assetsDir, u.hostname, pathname + qhash);
  } catch { return path.join(assetsDir, "misc", Math.random().toString(36).slice(2)); }
}

// Build the API URL for serving a local asset file
function assetApiUrl(localAbsPath: string, assetsDir: string, sessionId: string): string | null {
  try {
    // localAbsPath = {assetsDir}/{hostname}/path/to/file
    // assetsDir   = {outputDir}/assets
    // API base    = /api/viewer/site/{sessionId}/
    const rel = path.relative(assetsDir, localAbsPath).replace(/\\/g, "/");
    return `/api/viewer/site/${sessionId}/assets/${rel}`;
  } catch { return null; }
}

interface PageAssets { map: Map<string, string>; dir: string; } // absoluteUrl -> localAbsPath

async function setupAssetInterception(page: Page, assetsDir: string, signal: AbortSignal): Promise<PageAssets> {
  const assetMap = new Map<string, string>();
  page.on("response", async (response: Response) => {
    if (signal.aborted) return;
    try {
      const url = response.url();
      if (!url || url.startsWith("data:") || url.startsWith("blob:")) return;
      const ct = response.headers()["content-type"] || "";
      if (!shouldCapture(url, ct)) return;
      const cl = parseInt(response.headers()["content-length"] || "0", 10);
      if (cl > 80 * 1024 * 1024) return; // skip >80MB
      const localPath = urlToLocalPath(url, assetsDir);
      if (fs.existsSync(localPath)) { assetMap.set(url, localPath); return; }
      const body = await response.body().catch(() => null);
      if (!body || body.length === 0) return;
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, body);
      assetMap.set(url, localPath);
    } catch {}
  });
  return { map: assetMap, dir: assetsDir };
}

// ─── HTML rewriting ────────────────────────────────────────────────────────────

function rewriteHtmlAssets(
  html: string,
  pageUrl: string,
  sessionId: string,
  assets: PageAssets,
  internalPageMap: Map<string, string>
): string {
  const $ = cheerio.load(html);

  // Given a src attribute, return the API URL that serves the local copy
  function localUrl(src: string | undefined): string | null {
    if (!src || src.startsWith("data:") || src.startsWith("blob:")) return null;
    const full = normalizeUrl(src, pageUrl);
    if (!full) return null;
    const localPath = assets.map.get(full);
    if (!localPath) return null;
    return assetApiUrl(localPath, assets.dir, sessionId);
  }

  // <script src>
  $("script[src]").each((_, el) => {
    const u = localUrl($(el).attr("src"));
    if (u) $(el).attr("src", u);
  });

  // <link href>
  $("link[href]").each((_, el) => {
    const u = localUrl($(el).attr("href"));
    if (u) $(el).attr("href", u);
  });

  // <img src / srcset / data-src>
  $("img").each((_, el) => {
    const u = localUrl($(el).attr("src"));
    if (u) $(el).attr("src", u);
    const srcset = $(el).attr("srcset");
    if (srcset) {
      const rw = srcset.split(",").map((part) => {
        const [url, ...rest] = part.trim().split(/\s+/);
        const lu = localUrl(url);
        return lu ? [lu, ...rest].join(" ") : part;
      }).join(", ");
      $(el).attr("srcset", rw);
    }
    for (const attr of ["data-src", "data-lazy-src", "data-original"]) {
      const v = $(el).attr(attr);
      if (v) { const u2 = localUrl(v); if (u2) $(el).attr(attr, u2); }
    }
  });

  // <source src>
  $("source").each((_, el) => {
    const u = localUrl($(el).attr("src"));
    if (u) $(el).attr("src", u);
  });

  // <video src / poster>
  $("video").each((_, el) => {
    const u = localUrl($(el).attr("src")); if (u) $(el).attr("src", u);
    const p = localUrl($(el).attr("poster")); if (p) $(el).attr("poster", p);
  });

  // inline style url()
  $("[style]").each((_, el) => {
    let style = $(el).attr("style") || "";
    style = style.replace(/url\(['"]?([^'")\s]+)['"]?\)/g, (m, raw) => {
      const u = localUrl(raw);
      return u ? `url('${u}')` : m;
    });
    $(el).attr("style", style);
  });

  // <style> tag url()
  $("style").each((_, el) => {
    let css = $(el).html() || "";
    css = css.replace(/url\(['"]?([^'")\s]+)['"]?\)/g, (m, raw) => {
      const u = localUrl(raw);
      return u ? `url('${u}')` : m;
    });
    $(el).html(css);
  });

  // <a href> internal pages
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

// ─── Screenshot overlay ────────────────────────────────────────────────────────

function injectScreenshotOverlay(html: string, screenshotApiUrl: string, hasWebGL: boolean): string {
  const overlay = `
<div id="__crawl_overlay__" style="
  position:fixed;top:0;left:0;width:100%;height:100%;
  background:#0a0a0a;z-index:2147483647;
  display:flex;flex-direction:column;overflow:hidden;
  font-family:monospace;
">
  <div style="
    position:absolute;top:0;left:0;right:0;
    background:rgba(0,0,0,0.85);
    padding:8px 16px;display:flex;align-items:center;gap:12px;
    z-index:1;border-bottom:1px solid rgba(0,255,200,0.3);
  ">
    <span style="color:#00ffc8;font-size:11px;letter-spacing:1px;font-weight:bold;">
      ◉ RENDERED SNAPSHOT${hasWebGL ? " · WebGL/3D" : ""}
    </span>
    <span style="color:rgba(255,255,255,0.4);font-size:11px;flex:1;">
      Playwright Chromium — captured after full JS execution
    </span>
    <button
      onclick="document.getElementById('__crawl_overlay__').remove();document.body.style.overflow='';"
      style="
        background:rgba(0,255,200,0.15);color:#00ffc8;
        border:1px solid rgba(0,255,200,0.4);
        padding:5px 14px;cursor:pointer;font-family:monospace;font-size:11px;
        letter-spacing:1px;border-radius:3px;
      "
      title="Remove overlay and try to load the saved JS version">
      ▶ TRY LIVE JS VERSION
    </button>
  </div>
  <div style="flex:1;overflow:auto;padding-top:36px;">
    <img src="${screenshotApiUrl}"
      style="width:100%;display:block;max-width:100%;"
      alt="Rendered page screenshot" />
  </div>
</div>`;

  // Inject right after <body>
  if (html.includes("<body")) {
    return html.replace(/(<body[^>]*>)/i, `$1${overlay}`);
  }
  return overlay + html;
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

// ─── Live DOM extraction (links, images, routes) ───────────────────────────────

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

    // Standard <a> tags
    document.querySelectorAll("a[href]").forEach((el: any) => {
      const full = resolve(el.href);
      if (full && sameDomain(full)) linkSet.add(full);
    });

    // Next.js router data — extract known routes
    try {
      const nd = (window as any).__NEXT_DATA__;
      if (nd) {
        // buildManifest pages list
        const manifest = (window as any).__BUILD_MANIFEST || nd.buildManifest;
        if (manifest && manifest.pages) {
          Object.keys(manifest.pages).forEach((route) => {
            if (route === "/_app" || route === "/_document" || route === "/_error" || route.includes("[")) return;
            const full = resolve(route);
            if (full && sameDomain(full)) linkSet.add(full);
          });
        }
        // Current page router routes from nextjs router
        const router = (window as any).next?.router;
        if (router && router.routes) {
          Object.keys(router.routes).forEach((r) => {
            const full = resolve(r);
            if (full && sameDomain(full)) linkSet.add(full);
          });
        }
      }
    } catch {}

    // Nuxt.js routes
    try {
      const nuxtRoutes = (window as any).__nuxt_routes__ || (window as any).$nuxt?.$router?.options?.routes;
      if (nuxtRoutes) {
        nuxtRoutes.forEach((r: any) => {
          const full = resolve(r.path || r);
          if (full && sameDomain(full)) linkSet.add(full);
        });
      }
    } catch {}

    // data-href attributes (some SPAs)
    document.querySelectorAll("[data-href]").forEach((el: any) => {
      const full = resolve(el.dataset.href);
      if (full && sameDomain(full)) linkSet.add(full);
    });

    const images: string[] = [];
    document.querySelectorAll("img").forEach((img: any) => {
      [img.src, img.dataset?.src].forEach((s: string) => {
        const full = resolve(s || "");
        if (full) images.push(full);
      });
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

async function scrollToTriggerLazyLoad(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
    let cur = 0;
    const t = setInterval(() => {
      window.scrollBy(0, 400);
      cur += 400;
      if (cur >= h) { clearInterval(t); window.scrollTo(0, 0); resolve(); }
    }, 60);
  })).catch(() => {});
  await page.waitForTimeout(800);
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
    const internalPageMap = new Map<string, string>(); // url -> htmlFilename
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

        // ── 1. Intercept all asset responses ──────────────────────────────────
        const pageAssets = await setupAssetInterception(page, assetsDir, signal);

        // ── 2. Navigate ───────────────────────────────────────────────────────
        addLog(session, "info", "Loading page...", currentUrl, depth);
        try {
          await page.goto(currentUrl, { waitUntil: "domcontentloaded", timeout: 35000 });
        } catch (e: any) {
          addLog(session, "warn", `Navigation: ${e.message}`, currentUrl, depth);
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

        const extraDelay = isSpa ? 4000 : 1500;
        if (isSpa) addLog(session, "info", `SPA/canvas detected — ${extraDelay}ms stabilization`, currentUrl, depth);

        // ── 4. Wait for full hydration ────────────────────────────────────────
        addLog(session, "info", "Waiting for full JS execution & networkidle...", currentUrl, depth);
        await waitForSpa(page, extraDelay);

        // ── 5. Scroll → trigger lazy loads ────────────────────────────────────
        await scrollToTriggerLazyLoad(page);
        await page.waitForTimeout(500); // Let more assets load after scroll

        // ── 6. Full-page screenshot (captures WebGL/canvas pixels) ────────────
        const screenshotFilename = `${pageSlug || "index"}.jpg`;
        const screenshotAbsPath = path.join(screenshotsDir, screenshotFilename);
        let screenshotApiUrl = "";
        try {
          await page.screenshot({ path: screenshotAbsPath, type: "jpeg", quality: 90, fullPage: false });
          const screenshotRelInSession = path.relative(outputDir, screenshotAbsPath).replace(/\\/g, "/");
          screenshotApiUrl = `/api/viewer/site/${sessionId}/${screenshotRelInSession}`;
          pageEntry.screenshotPath = screenshotRelInSession;
          addLog(session, "info", `Screenshot saved (${screenshotFilename})`, currentUrl, depth);
        } catch (e: any) {
          addLog(session, "warn", `Screenshot failed: ${e.message}`, currentUrl, depth);
        }

        // ── 7. Extract from live rendered DOM ────────────────────────────────
        addLog(session, "info", "Extracting live DOM: links, images, routes...", currentUrl, depth);
        let liveData: LiveData = { links: [], images: [], hasCanvas: false, hasWebGL: false };
        try { liveData = await extractLiveData(page, currentUrl, startUrl); } catch {}

        if (liveData.hasWebGL) addLog(session, "info", "WebGL/3D detected", currentUrl, depth);

        // ── 8. Get final rendered HTML ────────────────────────────────────────
        const html = await page.content();
        await page.close();

        // ── 9. BFS: enqueue same-domain links ─────────────────────────────────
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

        const capturedCount = pageAssets.map.size;
        session.imagesDownloaded += liveData.images.length;
        pageEntry.assetsDownloaded = capturedCount;

        addLog(
          session, "info",
          `Live DOM: ${liveData.links.length} links, ${liveData.images.length} images | Network: ${capturedCount} assets captured`,
          currentUrl, depth
        );

        // ── 10. Rewrite HTML — all asset URLs → absolute API paths ────────────
        let finalHtml = rewriteHtmlAssets(html, currentUrl, sessionId, pageAssets, internalPageMap);

        // ── 11. Inject screenshot overlay (shows the actual rendered result) ──
        if (screenshotApiUrl) {
          finalHtml = injectScreenshotOverlay(finalHtml, screenshotApiUrl, liveData.hasWebGL);
          addLog(session, "info", "Injected screenshot overlay (shows rendered 3D/WebGL result)", currentUrl, depth);
        }

        const htmlPath = path.join(outputDir, htmlFilename);
        fs.writeFileSync(htmlPath, finalHtml, "utf-8");
        pageEntry.localPath = htmlFilename;
        session.pagesCrawled++;

        addLog(session, "info", `✓ Saved: ${htmlFilename} (${Math.round(finalHtml.length / 1024)}KB, ${capturedCount} assets)`, currentUrl, depth);
      } catch (err: any) {
        pageEntry.status = "error";
        pageEntry.error = err.message;
        addLog(session, "error", `✗ Failed: ${err.message}`, currentUrl, depth);
      }

      session.pages.push(pageEntry);
      fs.writeFileSync(
        path.join(outputDir, "links.json"),
        JSON.stringify({ sessionId, baseUrl: startUrl, crawledAt: new Date().toISOString(), pages: session.pages }, null, 2),
        "utf-8"
      );
    }

    if (signal.aborted) {
      addLog(session, "warn", "Crawl stopped by user");
      session.status = "stopped";
    } else {
      addLog(session, "info", `✓ Crawl complete — ${session.pagesCrawled} pages, ${session.imagesDownloaded} images`);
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
