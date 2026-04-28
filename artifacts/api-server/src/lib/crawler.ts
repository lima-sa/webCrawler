import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { execSync } from "child_process";
import * as cheerio from "cheerio";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import * as http from "http";
import { URL } from "url";
import { logger } from "./logger";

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
    if (rawUrl.startsWith("data:") || rawUrl.startsWith("javascript:") || rawUrl.startsWith("mailto:")) return null;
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
    const a = new URL(url);
    const b = new URL(base);
    return a.hostname === b.hostname;
  } catch {
    return false;
  }
}

async function downloadBinary(fileUrl: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const u = new URL(fileUrl);
    const mod = u.protocol === "https:" ? https : http;
    const file = fs.createWriteStream(destPath);
    const req = mod.get(
      fileUrl,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
          "Accept": "*/*",
        },
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          file.close();
          fs.unlink(destPath, () => {});
          downloadBinary(res.headers.location as string, destPath).then(resolve).catch(reject);
          return;
        }
        if (res.statusCode && res.statusCode >= 400) {
          file.close();
          fs.unlink(destPath, () => {});
          reject(new Error(`HTTP ${res.statusCode} for ${fileUrl}`));
          return;
        }
        res.pipe(file);
        file.on("finish", () => file.close(() => resolve()));
      }
    );
    req.on("error", (err) => {
      fs.unlink(destPath, () => {});
      reject(err);
    });
    req.setTimeout(20000, () => {
      req.destroy();
      fs.unlink(destPath, () => {});
      reject(new Error("Timeout downloading " + fileUrl));
    });
  });
}

async function waitForSpaReady(page: Page, extraDelay = 2000): Promise<void> {
  try {
    await page.waitForLoadState("networkidle", { timeout: 20000 });
  } catch {
    // networkidle timed out — page still usable
  }

  // Wait for DOM to stop mutating (SPA hydration indicator)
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
            }, 500);
          });
          observer.observe(document.body, { childList: true, subtree: true, attributes: true });
          timer = setTimeout(() => {
            observer.disconnect();
            resolve(true);
          }, 1500);
        });
      },
      { timeout: 8000 }
    );
  } catch {
    // DOM stabilization timed out — proceed anyway
  }

  await page.waitForTimeout(extraDelay);
}

interface LivePageData {
  links: string[];
  images: string[];
  stylesheets: string[];
  title: string;
  hasCanvas: boolean;
  hasWebGL: boolean;
}

async function extractLivePageData(page: Page, pageUrl: string, baseUrl: string): Promise<LivePageData> {
  return page.evaluate(
    ({ pageUrl, baseUrl }) => {
      function resolve(href: string): string | null {
        try {
          if (!href || href.startsWith("data:") || href.startsWith("javascript:") || href.startsWith("mailto:")) return null;
          const u = new URL(href, pageUrl);
          if (u.protocol !== "http:" && u.protocol !== "https:") return null;
          u.hash = "";
          return u.href;
        } catch {
          return null;
        }
      }

      function sameDomain(url: string): boolean {
        try {
          return new URL(url).hostname === new URL(baseUrl).hostname;
        } catch {
          return false;
        }
      }

      const links: string[] = [];
      document.querySelectorAll("a[href]").forEach((el) => {
        const href = (el as HTMLAnchorElement).href;
        const full = resolve(href);
        if (full && sameDomain(full)) links.push(full);
      });

      const images: string[] = [];

      document.querySelectorAll("img").forEach((img) => {
        const srcs = [img.src, img.dataset["src"], img.dataset["lazySrc"]];
        for (const s of srcs) {
          const full = resolve(s || "");
          if (full) images.push(full);
        }
        if (img.srcset) {
          img.srcset.split(",").forEach((part) => {
            const s = part.trim().split(/\s+/)[0];
            const full = resolve(s || "");
            if (full) images.push(full);
          });
        }
      });

      document.querySelectorAll("[style]").forEach((el) => {
        const style = (el as HTMLElement).style.backgroundImage || "";
        const m = style.match(/url\(['"]?([^'")\s]+)['"]?\)/);
        if (m) {
          const full = resolve(m[1]);
          if (full) images.push(full);
        }
      });

      // Computed background images on visible elements
      document.querySelectorAll("*").forEach((el) => {
        try {
          const bg = window.getComputedStyle(el).backgroundImage;
          if (bg && bg !== "none") {
            const m = bg.match(/url\(['"]?([^'")\s]+)['"]?\)/g);
            if (m) {
              m.forEach((u) => {
                const inner = u.replace(/url\(['"]?/, "").replace(/['"]?\)$/, "");
                const full = resolve(inner);
                if (full) images.push(full);
              });
            }
          }
        } catch {}
      });

      const stylesheets: string[] = [];
      document.querySelectorAll("link[rel='stylesheet'][href]").forEach((el) => {
        const full = resolve((el as HTMLLinkElement).href);
        if (full) stylesheets.push(full);
      });

      const hasCanvas = document.querySelectorAll("canvas").length > 0;
      let hasWebGL = false;
      document.querySelectorAll("canvas").forEach((c) => {
        try {
          if (c.getContext("webgl") || c.getContext("webgl2")) hasWebGL = true;
        } catch {}
      });

      return {
        links: [...new Set(links)],
        images: [...new Set(images)],
        stylesheets: [...new Set(stylesheets)],
        title: document.title,
        hasCanvas,
        hasWebGL,
      };
    },
    { pageUrl, baseUrl }
  );
}

async function inlineStylesheets(
  html: string,
  stylesheets: string[],
  cssDir: string,
  cssLocalMap: Map<string, string>,
  session: CrawlSessionData,
  depth: number,
  signal: AbortSignal
): Promise<string> {
  const $ = cheerio.load(html);

  for (const cssUrl of stylesheets) {
    if (signal.aborted) break;
    if (cssLocalMap.has(cssUrl)) {
      const localCss = cssLocalMap.get(cssUrl)!;
      $(`link[rel='stylesheet'][href]`).each((_, el) => {
        try {
          const href = $(el).attr("href");
          if (!href) return;
          const full = normalizeUrl(href, cssUrl);
          if (full === cssUrl) {
            $(el).attr("href", path.relative(path.dirname(cssDir), localCss));
          }
        } catch {}
      });
      continue;
    }

    try {
      const ext = ".css";
      const cssFilename = `css_${Math.random().toString(36).slice(2)}${ext}`;
      const cssPath = path.join(cssDir, cssFilename);
      await downloadBinary(cssUrl, cssPath);
      cssLocalMap.set(cssUrl, cssPath);

      $(`link[rel='stylesheet']`).each((_, el) => {
        try {
          const elHref = $(el).attr("href") || "";
          const full = normalizeUrl(elHref, cssUrl);
          if (full === cssUrl) {
            $(el).attr("href", path.join("css", cssFilename));
          }
        } catch {}
      });
      addLog(session, "info", `Downloaded CSS: ${cssFilename}`, cssUrl, depth);
    } catch (e: any) {
      addLog(session, "warn", `Failed to download CSS: ${e.message}`, cssUrl, depth);
    }
  }

  return $.html();
}

function rewriteHtmlForLocal(
  html: string,
  pageUrl: string,
  outputDir: string,
  imageLocalMap: Map<string, string>
): string {
  const $ = cheerio.load(html);

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    const full = normalizeUrl(href, pageUrl);
    if (full && isSameDomain(full, pageUrl)) {
      const slug = sanitizeFilename(full);
      $(el).attr("href", slug + ".html");
    }
  });

  $("img").each((_, el) => {
    const src = $(el).attr("src");
    if (src && !src.startsWith("data:")) {
      const full = normalizeUrl(src, pageUrl);
      if (full && imageLocalMap.has(full)) {
        $(el).attr("src", path.relative(outputDir, imageLocalMap.get(full)!));
      }
    }
    const srcset = $(el).attr("srcset");
    if (srcset) {
      const rewritten = srcset
        .split(",")
        .map((part) => {
          const [url, ...rest] = part.trim().split(/\s+/);
          const full = normalizeUrl(url, pageUrl);
          if (full && imageLocalMap.has(full)) {
            return [path.relative(outputDir, imageLocalMap.get(full)!), ...rest].join(" ");
          }
          return part;
        })
        .join(", ");
      $(el).attr("srcset", rewritten);
    }
  });

  $("[style]").each((_, el) => {
    let style = $(el).attr("style") || "";
    style = style.replace(/url\(['"]?([^'")\s]+)['"]?\)/g, (match, url) => {
      const full = normalizeUrl(url, pageUrl);
      if (full && imageLocalMap.has(full)) {
        const local = path.relative(outputDir, imageLocalMap.get(full)!);
        return `url('${local}')`;
      }
      return match;
    });
    $(el).attr("style", style);
  });

  return $.html();
}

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

  fs.mkdirSync(outputDir, { recursive: true });
  const imagesDir = path.join(outputDir, "images");
  const cssDir = path.join(outputDir, "css");
  const screenshotsDir = path.join(outputDir, "screenshots");
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(cssDir, { recursive: true });
  fs.mkdirSync(screenshotsDir, { recursive: true });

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
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      viewport: { width: 1440, height: 900 },
      javaScriptEnabled: true,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: {
        "Accept-Language": "en-US,en;q=0.9",
      },
    });

    const visited = new Set<string>();
    const imageLocalMap = new Map<string, string>();
    const cssLocalMap = new Map<string, string>();
    const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];

    addLog(session, "info", `BFS crawl started: ${startUrl} (max depth: ${maxDepth})`, startUrl, 0);

    while (queue.length > 0 && !signal.aborted) {
      const item = queue.shift()!;
      const { url: currentUrl, depth } = item;

      if (visited.has(currentUrl)) continue;
      if (depth > maxDepth) continue;
      visited.add(currentUrl);

      addLog(session, "info", `[depth ${depth}/${maxDepth}] Navigating to: ${currentUrl}`, currentUrl, depth);

      const pageEntry: PageEntry = {
        url: currentUrl,
        localPath: "",
        screenshotPath: null,
        depth,
        links: [],
        images: [],
        status: "success",
        error: null,
      };

      try {
        const page = await context.newPage();
        page.setDefaultTimeout(45000);

        // Phase 1: Navigate and wait for DOMContentLoaded
        addLog(session, "info", `Loading page...`, currentUrl, depth);
        try {
          await page.goto(currentUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        } catch (navErr: any) {
          addLog(session, "warn", `Navigation partial error: ${navErr.message}`, currentUrl, depth);
        }

        // Phase 2: Wait for SPA hydration (networkidle + DOM mutation settle)
        addLog(session, "info", `Waiting for SPA hydration / networkidle...`, currentUrl, depth);

        // Check if site uses heavy JS (Three.js / Canvas / WebGL)
        const hasSpaIndicators = await page.evaluate(() => {
          return (
            typeof (window as any).__REACT_FIBER_COUNTER__ !== "undefined" ||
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

        const extraDelay = hasSpaIndicators ? 3000 : 1500;
        if (hasSpaIndicators) {
          addLog(session, "info", `SPA/canvas detected — using extended stabilization (${extraDelay}ms)`, currentUrl, depth);
        }

        await waitForSpaReady(page, extraDelay);

        // Phase 3: Scroll to trigger lazy-loaded content
        await page.evaluate(() => {
          return new Promise<void>((resolve) => {
            const totalHeight = document.body.scrollHeight;
            const step = 300;
            let current = 0;
            const timer = setInterval(() => {
              window.scrollBy(0, step);
              current += step;
              if (current >= totalHeight) {
                clearInterval(timer);
                window.scrollTo(0, 0);
                resolve();
              }
            }, 80);
          });
        }).catch(() => {});

        // Brief settle after scroll
        await page.waitForTimeout(800);

        // Phase 4: Extract live data from rendered DOM
        addLog(session, "info", `Extracting rendered DOM data...`, currentUrl, depth);
        let liveData: LivePageData;
        try {
          liveData = await extractLivePageData(page, currentUrl, startUrl);
        } catch {
          liveData = { links: [], images: [], stylesheets: [], title: "", hasCanvas: false, hasWebGL: false };
        }

        if (liveData.hasWebGL) {
          addLog(session, "info", `WebGL detected on page`, currentUrl, depth);
        }
        if (liveData.hasCanvas) {
          addLog(session, "info", `Canvas element detected on page`, currentUrl, depth);
        }

        // Phase 5: Screenshot (full page)
        try {
          const screenshotFilename = `${sanitizeFilename(currentUrl)}.jpg`;
          const screenshotPath = path.join(screenshotsDir, screenshotFilename);
          await page.screenshot({ path: screenshotPath, type: "jpeg", quality: 80, fullPage: false });
          pageEntry.screenshotPath = path.join("screenshots", screenshotFilename);
          addLog(session, "info", `Screenshot saved: ${screenshotFilename}`, currentUrl, depth);
        } catch (ssErr: any) {
          addLog(session, "warn", `Screenshot failed: ${ssErr.message}`, currentUrl, depth);
        }

        // Phase 6: Get final rendered HTML
        const html = await page.content();
        await page.close();

        // Phase 7: Enqueue same-domain links (BFS)
        const pageLinks = liveData.links;
        const pageImages = liveData.images;

        session.linksFound += pageLinks.length;
        pageEntry.links = pageLinks;
        pageEntry.images = pageImages;

        addLog(session, "info", `Found ${pageLinks.length} links, ${pageImages.length} images, ${liveData.stylesheets.length} stylesheets`, currentUrl, depth);

        if (depth < maxDepth) {
          for (const link of pageLinks) {
            if (!visited.has(link) && isSameDomain(link, startUrl)) {
              queue.push({ url: link, depth: depth + 1 });
            }
          }
        }

        // Phase 8: Download images
        let imgCount = 0;
        for (const imgUrl of pageImages) {
          if (signal.aborted) break;
          if (imageLocalMap.has(imgUrl)) continue;
          try {
            const imgU = new URL(imgUrl);
            const ext = path.extname(imgU.pathname) || ".bin";
            const imgFilename = `img_${Math.random().toString(36).slice(2)}${ext}`;
            const imgPath = path.join(imagesDir, imgFilename);
            await downloadBinary(imgUrl, imgPath);
            imageLocalMap.set(imgUrl, imgPath);
            session.imagesDownloaded++;
            imgCount++;
          } catch (imgErr: any) {
            addLog(session, "warn", `Image download failed: ${imgErr.message}`, imgUrl, depth);
          }
        }
        if (imgCount > 0) {
          addLog(session, "info", `Downloaded ${imgCount} images`, currentUrl, depth);
        }

        // Phase 9: Download CSS stylesheets
        let cssWithImages = html;
        try {
          cssWithImages = await inlineStylesheets(html, liveData.stylesheets, cssDir, cssLocalMap, session, depth, signal);
        } catch {}

        // Phase 10: Rewrite HTML for local viewing (links + images)
        const rewritten = rewriteHtmlForLocal(cssWithImages, currentUrl, outputDir, imageLocalMap);

        const slug = sanitizeFilename(currentUrl);
        const htmlFilename = slug === "index" || slug === "" ? "index.html" : `${slug}.html`;
        const htmlPath = path.join(outputDir, htmlFilename);
        fs.writeFileSync(htmlPath, rewritten, "utf-8");

        pageEntry.localPath = htmlFilename;
        session.pagesCrawled++;
        addLog(session, "info", `Saved: ${htmlFilename} (${Math.round(rewritten.length / 1024)}KB)`, currentUrl, depth);
      } catch (err: any) {
        pageEntry.status = "error";
        pageEntry.error = err.message;
        addLog(session, "error", `Failed to crawl: ${err.message}`, currentUrl, depth);
      }

      session.pages.push(pageEntry);

      const linkIndex = {
        sessionId,
        baseUrl: startUrl,
        crawledAt: new Date().toISOString(),
        pages: session.pages,
      };
      fs.writeFileSync(path.join(outputDir, "links.json"), JSON.stringify(linkIndex, null, 2), "utf-8");
    }

    if (signal.aborted) {
      addLog(session, "warn", "Crawl stopped by user");
      session.status = "stopped";
    } else {
      addLog(
        session,
        "info",
        `Crawl complete — pages: ${session.pagesCrawled}, images: ${session.imagesDownloaded}, links: ${session.linksFound}`
      );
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
