import { chromium, type Browser, type BrowserContext, type Page, type Response } from "playwright";
import { execSync } from "child_process";
import * as cheerio from "cheerio";
import * as fs from "fs";
import * as path from "path";
import { URL } from "url";
import { logger } from "./logger";

// ─── Nix Chromium detection ───────────────────────────────────────────────────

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
    const result = execSync(
      "find /nix/store -maxdepth 3 -name 'chrome' -path '*/chrome-linux/chrome' 2>/dev/null | head -1",
      { encoding: "utf-8", timeout: 8000 }
    ).trim();
    if (result) return result;
  } catch {}
  return null;
}

const NIX_CHROMIUM_EXECUTABLE = findNixChromiumExecutable();

// ─── Types ───────────────────────────────────────────────────────────────────

export type CrawlStatus = "pending" | "running" | "completed" | "stopped" | "error";
export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  time: string;
  level: LogLevel;
  message: string;
  url: string | null;
  depth: number | null;
}

export interface PageEntry {
  url: string;
  localPath: string;
  screenshotPath: string | null;
  depth: number;
  links: string[];
  images: string[];
  assetsDownloaded: number;
  status: "success" | "error" | "skipped";
  error: string | null;
}

export interface CrawlSessionData {
  id: string;
  url: string;
  depth: number;
  status: CrawlStatus;
  startedAt: string;
  completedAt: string | null;
  outputDir: string;
  pagesCrawled: number;
  imagesDownloaded: number;
  linksFound: number;
  error: string | null;
  log: LogEntry[];
  pages: PageEntry[];
}

// ─── Session store ────────────────────────────────────────────────────────────

const sessions = new Map<string, CrawlSessionData>();
const abortControllers = new Map<string, AbortController>();

export function getSession(id: string): CrawlSessionData | undefined {
  return sessions.get(id);
}

export function getAllSessions(): CrawlSessionData[] {
  return Array.from(sessions.values()).sort(
    (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
  );
}

export function stopSession(id: string): CrawlSessionData | null {
  const session = sessions.get(id);
  if (!session) return null;
  const ctrl = abortControllers.get(id);
  if (ctrl) ctrl.abort();
  if (session.status === "running") {
    session.status = "stopped";
    session.completedAt = new Date().toISOString();
  }
  return session;
}

export function createSession(id: string, url: string, depth: number, outputDir: string): CrawlSessionData {
  const session: CrawlSessionData = {
    id,
    url,
    depth,
    status: "pending",
    startedAt: new Date().toISOString(),
    completedAt: null,
    outputDir,
    pagesCrawled: 0,
    imagesDownloaded: 0,
    linksFound: 0,
    error: null,
    log: [],
    pages: [],
  };
  sessions.set(id, session);
  return session;
}

// ─── Logging ──────────────────────────────────────────────────────────────────

function addLog(session: CrawlSessionData, level: LogLevel, message: string, url?: string, depth?: number) {
  const entry: LogEntry = {
    time: new Date().toISOString(),
    level,
    message,
    url: url ?? null,
    depth: depth ?? null,
  };
  session.log.push(entry);
  if (level === "error") {
    logger.error({ sessionId: session.id, message, url, depth }, "crawler log");
  } else {
    logger.info({ sessionId: session.id, message, url, depth }, "crawler log");
  }
}

// ─── URL utilities ────────────────────────────────────────────────────────────

function sanitizeFilename(url: string): string {
  try {
    const u = new URL(url);
    let p = u.pathname;
    if (!p || p === "/") p = "index";
    p = p.replace(/^\//, "").replace(/\//g, "_").replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!p) p = "index";
    if (p.length > 80) p = p.slice(0, 80);
    return p;
  } catch {
    return "page_" + Math.random().toString(36).slice(2);
  }
}

function normalizeUrl(rawUrl: string, baseUrl: string): string | null {
  try {
    if (!rawUrl || rawUrl.startsWith("data:") || rawUrl.startsWith("javascript:") || rawUrl.startsWith("mailto:") || rawUrl.startsWith("blob:")) return null;
    const u = new URL(rawUrl, baseUrl);
    u.hash = "";
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch {
    return null;
  }
}

function isSameDomain(url: string, base: string): boolean {
  try {
    return new URL(url).hostname === new URL(base).hostname;
  } catch {
    return false;
  }
}

// ─── Asset interception ───────────────────────────────────────────────────────

// Asset file extensions we want to capture
const ASSET_EXTENSIONS = /\.(js|mjs|cjs|css|png|jpg|jpeg|gif|webp|svg|avif|woff|woff2|ttf|otf|eot|wasm|glb|gltf|bin|mp4|webm|ogg|mp3|json|ico)(\?.*)?$/i;

// Content types we want to capture
const ASSET_CONTENT_TYPES = [
  "javascript", "ecmascript",
  "css",
  "image/",
  "font/", "application/font",
  "application/wasm",
  "model/gltf",
  "application/octet-stream",
  "application/json",
  "audio/", "video/",
];

function shouldCaptureAsset(url: string, contentType: string): boolean {
  if (!url || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("chrome-extension:")) return false;
  if (ASSET_EXTENSIONS.test(url.split("?")[0])) return true;
  return ASSET_CONTENT_TYPES.some((ct) => contentType.includes(ct));
}

function urlToLocalAssetPath(assetUrl: string, assetsDir: string): string {
  try {
    const u = new URL(assetUrl);
    // Strip query params from path but use a hash suffix for uniqueness if needed
    let pathname = u.pathname.replace(/^\//, "");
    if (!pathname) pathname = "index";
    const localPath = path.join(assetsDir, u.hostname, pathname);
    return localPath;
  } catch {
    return path.join(assetsDir, "unknown", Math.random().toString(36).slice(2));
  }
}

function assetLocalRelUrl(assetUrl: string, pageOutputDir: string, assetsDir: string): string | null {
  try {
    const u = new URL(assetUrl);
    let pathname = u.pathname.replace(/^\//, "");
    if (!pathname) pathname = "index";
    const localPath = path.join(assetsDir, u.hostname, pathname);
    const rel = path.relative(pageOutputDir, localPath).replace(/\\/g, "/");
    return rel;
  } catch {
    return null;
  }
}

interface PageAssets {
  // assetAbsoluteUrl -> localFilePath
  map: Map<string, string>;
  dir: string;
}

async function setupAssetInterception(page: Page, assetsDir: string, signal: AbortSignal): Promise<PageAssets> {
  const assetMap = new Map<string, string>();

  page.on("response", async (response: Response) => {
    if (signal.aborted) return;
    try {
      const url = response.url();
      if (!url || url.startsWith("data:") || url.startsWith("blob:")) return;

      const contentType = response.headers()["content-type"] || "";
      if (!shouldCaptureAsset(url, contentType)) return;

      // Skip very large assets (> 50MB)
      const contentLength = parseInt(response.headers()["content-length"] || "0", 10);
      if (contentLength > 50 * 1024 * 1024) return;

      const localPath = urlToLocalAssetPath(url, assetsDir);
      if (fs.existsSync(localPath)) {
        assetMap.set(url, localPath);
        return;
      }

      const body = await response.body().catch(() => null);
      if (!body || body.length === 0) return;

      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, body);
      assetMap.set(url, localPath);
    } catch {
      // Ignore errors from individual asset captures
    }
  });

  return { map: assetMap, dir: assetsDir };
}

// ─── HTML rewriting ───────────────────────────────────────────────────────────

function rewriteHtmlAssets(
  html: string,
  pageUrl: string,
  pageOutputDir: string,
  assets: PageAssets,
  internalPageMap: Map<string, string>
): string {
  const $ = cheerio.load(html);

  function localAssetSrc(src: string): string | null {
    const full = normalizeUrl(src, pageUrl);
    if (!full) return null;
    const localPath = assets.map.get(full);
    if (!localPath) return null;
    return path.relative(pageOutputDir, localPath).replace(/\\/g, "/");
  }

  // <script src>
  $("script[src]").each((_, el) => {
    const src = $(el).attr("src");
    if (!src || src.startsWith("data:")) return;
    const local = localAssetSrc(src);
    if (local) $(el).attr("src", local);
  });

  // <link href> — stylesheets, preload
  $("link[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href || href.startsWith("data:")) return;
    const local = localAssetSrc(href);
    if (local) $(el).attr("href", local);
  });

  // <img src / srcset / data-src>
  $("img").each((_, el) => {
    const src = $(el).attr("src");
    if (src && !src.startsWith("data:")) {
      const local = localAssetSrc(src);
      if (local) $(el).attr("src", local);
    }
    const srcset = $(el).attr("srcset");
    if (srcset) {
      const rewritten = srcset
        .split(",")
        .map((part) => {
          const [url, ...rest] = part.trim().split(/\s+/);
          const local = localAssetSrc(url);
          return local ? [local, ...rest].join(" ") : part;
        })
        .join(", ");
      $(el).attr("srcset", rewritten);
    }
    ["data-src", "data-lazy-src", "data-original"].forEach((attr) => {
      const v = $(el).attr(attr);
      if (v) {
        const local = localAssetSrc(v);
        if (local) $(el).attr(attr, local);
      }
    });
  });

  // <source src / srcset>
  $("source").each((_, el) => {
    const src = $(el).attr("src");
    if (src) {
      const local = localAssetSrc(src);
      if (local) $(el).attr("src", local);
    }
  });

  // <video src / poster>
  $("video").each((_, el) => {
    const src = $(el).attr("src");
    if (src) {
      const local = localAssetSrc(src);
      if (local) $(el).attr("src", local);
    }
    const poster = $(el).attr("poster");
    if (poster) {
      const local = localAssetSrc(poster);
      if (local) $(el).attr("poster", local);
    }
  });

  // inline style url()
  $("[style]").each((_, el) => {
    let style = $(el).attr("style") || "";
    style = style.replace(/url\(['"]?([^'")\s]+)['"]?\)/g, (match, rawUrl) => {
      const local = localAssetSrc(rawUrl);
      return local ? `url('${local}')` : match;
    });
    $(el).attr("style", style);
  });

  // <style> tag contents — url()
  $("style").each((_, el) => {
    let css = $(el).html() || "";
    css = css.replace(/url\(['"]?([^'")\s]+)['"]?\)/g, (match, rawUrl) => {
      const local = localAssetSrc(rawUrl);
      return local ? `url('${local}')` : match;
    });
    $(el).html(css);
  });

  // <a href> — rewrite internal page links
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    const full = normalizeUrl(href, pageUrl);
    if (full && isSameDomain(full, pageUrl) && internalPageMap.has(full)) {
      $(el).attr("href", internalPageMap.get(full)!);
    }
  });

  return $.html();
}

// ─── SPA waiting ──────────────────────────────────────────────────────────────

async function waitForSpaReady(page: Page, extraDelay: number): Promise<void> {
  try {
    await page.waitForLoadState("networkidle", { timeout: 25000 });
  } catch {
    // networkidle timed out — proceed anyway
  }

  // Wait for DOM to stop mutating
  try {
    await page.waitForFunction(
      () => {
        return new Promise<boolean>((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const observer = new MutationObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              observer.disconnect();
              resolve(true);
            }, 600);
          });
          observer.observe(document.body, { childList: true, subtree: true, attributes: true });
          timer = setTimeout(() => {
            observer.disconnect();
            resolve(true);
          }, 2000);
        });
      },
      { timeout: 10000 }
    );
  } catch {
    // DOM stabilization timed out — proceed anyway
  }

  await page.waitForTimeout(extraDelay);
}

// ─── Live DOM extraction ──────────────────────────────────────────────────────

interface LivePageData {
  links: string[];
  images: string[];
  title: string;
  hasCanvas: boolean;
  hasWebGL: boolean;
}

async function extractLivePageData(page: Page, pageUrl: string, baseUrl: string): Promise<LivePageData> {
  return page.evaluate(
    ({ pageUrl, baseUrl }) => {
      function resolve(href: string): string | null {
        try {
          if (!href || href.startsWith("data:") || href.startsWith("javascript:") || href.startsWith("blob:")) return null;
          const u = new URL(href, pageUrl);
          if (u.protocol !== "http:" && u.protocol !== "https:") return null;
          u.hash = "";
          return u.href;
        } catch {
          return null;
        }
      }
      function sameDomain(url: string): boolean {
        try { return new URL(url).hostname === new URL(baseUrl).hostname; } catch { return false; }
      }

      const links: string[] = [];
      document.querySelectorAll("a[href]").forEach((el) => {
        const href = (el as HTMLAnchorElement).href;
        const full = resolve(href);
        if (full && sameDomain(full)) links.push(full);
      });

      const images: string[] = [];
      document.querySelectorAll("img").forEach((img: any) => {
        [img.src, img.dataset["src"], img.dataset["lazySrc"]].forEach((s: string) => {
          const full = resolve(s || "");
          if (full) images.push(full);
        });
      });

      const hasCanvas = document.querySelectorAll("canvas").length > 0;
      let hasWebGL = false;
      document.querySelectorAll("canvas").forEach((c: any) => {
        try { if (c.getContext("webgl") || c.getContext("webgl2")) hasWebGL = true; } catch {}
      });

      return {
        links: [...new Set(links)],
        images: [...new Set(images)],
        title: document.title,
        hasCanvas,
        hasWebGL,
      };
    },
    { pageUrl, baseUrl }
  );
}

// ─── Canvas snapshot injection ────────────────────────────────────────────────

async function captureAndInjectCanvasSnapshots(
  page: Page,
  html: string,
  outputDir: string,
  screenshotsDir: string,
  pageSlug: string
): Promise<string> {
  // Capture each canvas as a data URL from the page
  const canvasDataUrls: string[] = await page.evaluate(() => {
    const canvases = Array.from(document.querySelectorAll("canvas"));
    return canvases.map((canvas: any) => {
      try {
        const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
        return dataUrl && dataUrl.length > 100 ? dataUrl : "";
      } catch {
        return "";
      }
    });
  }).catch(() => [] as string[]);

  if (!canvasDataUrls.length) return html;

  const $ = cheerio.load(html);
  const canvasEls = $("canvas").toArray();

  canvasDataUrls.forEach((dataUrl, i) => {
    if (!dataUrl || dataUrl === "data:," || !canvasEls[i]) return;
    try {
      const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, "");
      const buf = Buffer.from(base64, "base64");
      const snapFilename = `canvas_${pageSlug}_${i}.jpg`;
      const snapPath = path.join(screenshotsDir, snapFilename);
      fs.writeFileSync(snapPath, buf);

      const el = canvasEls[i];
      const width = $(el).attr("width") || "100%";
      const height = $(el).attr("height") || "auto";
      const relPath = path.relative(outputDir, snapPath).replace(/\\/g, "/");

      // Wrap canvas with an overlay image showing the snapshot
      $(el).after(
        `<img src="${relPath}" alt="Canvas snapshot" style="position:absolute;top:0;left:0;width:${width}px;height:${height}px;object-fit:cover;pointer-events:none;z-index:1;" />`
      );
      $(el).css("position", "relative");
    } catch {}
  });

  return $.html();
}

// ─── Lazy-load scroll trigger ──────────────────────────────────────────────────

async function triggerLazyLoad(page: Page): Promise<void> {
  await page.evaluate(() => {
    return new Promise<void>((resolve) => {
      const totalHeight = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
      const step = 400;
      let current = 0;
      const timer = setInterval(() => {
        window.scrollBy(0, step);
        current += step;
        if (current >= totalHeight) {
          clearInterval(timer);
          window.scrollTo(0, 0);
          resolve();
        }
      }, 60);
    });
  }).catch(() => {});
  await page.waitForTimeout(600);
}

// ─── Main crawl function ──────────────────────────────────────────────────────

export async function startCrawl(
  sessionId: string,
  startUrl: string,
  maxDepth: number,
  outputDir: string
): Promise<void> {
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
    const launchOptions: Parameters<typeof chromium.launch>[0] = {
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-first-run",
        "--no-zygote",
      ],
    };
    if (NIX_CHROMIUM_EXECUTABLE) {
      addLog(session, "info", `Using Chromium: ${NIX_CHROMIUM_EXECUTABLE}`);
      launchOptions.executablePath = NIX_CHROMIUM_EXECUTABLE;
    }
    browser = await chromium.launch(launchOptions);

    context = await browser.newContext({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      viewport: { width: 1440, height: 900 },
      javaScriptEnabled: true,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
    });

    const visited = new Set<string>();
    // internal page slug map for href rewriting: url -> relative .html filename
    const internalPageMap = new Map<string, string>();
    const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];

    addLog(session, "info", `BFS crawl started: ${startUrl} (max depth: ${maxDepth})`, startUrl, 0);

    while (queue.length > 0 && !signal.aborted) {
      const item = queue.shift()!;
      const { url: currentUrl, depth } = item;

      if (visited.has(currentUrl)) continue;
      if (depth > maxDepth) continue;
      visited.add(currentUrl);

      addLog(session, "info", `[depth ${depth}/${maxDepth}] Navigating: ${currentUrl}`, currentUrl, depth);

      const pageSlug = sanitizeFilename(currentUrl);
      const htmlFilename = (pageSlug === "index" || !pageSlug) ? "index.html" : `${pageSlug}.html`;
      internalPageMap.set(currentUrl, htmlFilename);

      const pageEntry: PageEntry = {
        url: currentUrl,
        localPath: "",
        screenshotPath: null,
        depth,
        links: [],
        images: [],
        assetsDownloaded: 0,
        status: "success",
        error: null,
      };

      try {
        const page = await context.newPage();
        page.setDefaultTimeout(45000);

        // ── Asset interception (captures ALL network responses for this page) ──
        const pageAssets = await setupAssetInterception(page, assetsDir, signal);

        // ── Phase 1: Navigate ──
        addLog(session, "info", `Loading page...`, currentUrl, depth);
        try {
          await page.goto(currentUrl, { waitUntil: "domcontentloaded", timeout: 35000 });
        } catch (navErr: any) {
          addLog(session, "warn", `Navigation warning: ${navErr.message}`, currentUrl, depth);
        }

        // ── Phase 2: Detect SPA ──
        const hasSpaIndicators: boolean = await page.evaluate(() => {
          return (
            typeof (window as any).THREE !== "undefined" ||
            typeof (window as any).React !== "undefined" ||
            typeof (window as any).__nuxt !== "undefined" ||
            typeof (window as any).__NEXT_DATA__ !== "undefined" ||
            document.querySelector("canvas") !== null ||
            document.querySelector("[data-reactroot]") !== null ||
            document.querySelector("#__nuxt") !== null ||
            document.querySelector("#__next") !== null
          );
        }).catch(() => false);

        const extraDelay = hasSpaIndicators ? 4000 : 1500;
        if (hasSpaIndicators) {
          addLog(session, "info", `SPA/canvas detected — extended stabilization (${extraDelay}ms)`, currentUrl, depth);
        }

        // ── Phase 3: Wait for SPA hydration ──
        addLog(session, "info", `Waiting for hydration / networkidle...`, currentUrl, depth);
        await waitForSpaReady(page, extraDelay);

        // ── Phase 4: Scroll to trigger lazy load ──
        await triggerLazyLoad(page);
        // Wait a bit more for any assets triggered by scroll
        await page.waitForTimeout(1000);

        // ── Phase 5: Extract live DOM data ──
        addLog(session, "info", `Extracting rendered DOM data...`, currentUrl, depth);
        let liveData: LivePageData = { links: [], images: [], title: "", hasCanvas: false, hasWebGL: false };
        try {
          liveData = await extractLivePageData(page, currentUrl, startUrl);
        } catch {}

        if (liveData.hasWebGL) addLog(session, "info", `WebGL detected`, currentUrl, depth);
        if (liveData.hasCanvas) addLog(session, "info", `Canvas detected — capturing snapshots`, currentUrl, depth);

        // ── Phase 6: Full-page screenshot ──
        try {
          const screenshotFilename = `${pageSlug}.jpg`;
          const screenshotPath = path.join(screenshotsDir, screenshotFilename);
          await page.screenshot({ path: screenshotPath, type: "jpeg", quality: 85, fullPage: false });
          pageEntry.screenshotPath = path.join("screenshots", screenshotFilename);
          addLog(session, "info", `Screenshot saved: ${screenshotFilename}`, currentUrl, depth);
        } catch (ssErr: any) {
          addLog(session, "warn", `Screenshot failed: ${ssErr.message}`, currentUrl, depth);
        }

        // ── Phase 7: Get rendered HTML ──
        let html = await page.content();

        // ── Phase 8: Canvas snapshot injection ──
        if (liveData.hasCanvas) {
          try {
            html = await captureAndInjectCanvasSnapshots(page, html, outputDir, screenshotsDir, pageSlug);
          } catch {}
        }

        await page.close();

        // ── Phase 9: BFS — enqueue same-domain links ──
        const pageLinks = liveData.links;
        session.linksFound += pageLinks.length;
        pageEntry.links = pageLinks;
        pageEntry.images = liveData.images;

        const assetsCount = pageAssets.map.size;
        addLog(
          session,
          "info",
          `Captured: ${pageLinks.length} links, ${liveData.images.length} images, ${assetsCount} assets intercepted`,
          currentUrl,
          depth
        );

        if (depth < maxDepth) {
          for (const link of pageLinks) {
            if (!visited.has(link) && isSameDomain(link, startUrl)) {
              queue.push({ url: link, depth: depth + 1 });
            }
          }
        }

        session.imagesDownloaded += liveData.images.length;
        pageEntry.assetsDownloaded = assetsCount;

        // ── Phase 10: Rewrite HTML with local asset paths ──
        const rewritten = rewriteHtmlAssets(html, currentUrl, outputDir, pageAssets, internalPageMap);

        const htmlPath = path.join(outputDir, htmlFilename);
        fs.writeFileSync(htmlPath, rewritten, "utf-8");

        pageEntry.localPath = htmlFilename;
        session.pagesCrawled++;
        addLog(
          session,
          "info",
          `Saved: ${htmlFilename} (${Math.round(rewritten.length / 1024)}KB, ${assetsCount} assets)`,
          currentUrl,
          depth
        );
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

    if (signal.aborted) {
      addLog(session, "warn", "Crawl stopped by user");
      session.status = "stopped";
    } else {
      addLog(session, "info", `Crawl complete — pages: ${session.pagesCrawled}, assets captured from ${assetsDir}`);
      session.status = "completed";
    }
  } catch (err: any) {
    addLog(session, "error", `Crawl failed: ${err.message}`);
    session.status = "error";
    session.error = err.message;
  } finally {
    try {
      await context?.close();
      await browser?.close();
    } catch {}
    session.completedAt = new Date().toISOString();
    abortControllers.delete(sessionId);
  }
}
