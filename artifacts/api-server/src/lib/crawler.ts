import { chromium, type Browser, type BrowserContext } from "playwright";
import { execSync } from "child_process";
import * as cheerio from "cheerio";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import * as http from "http";
import { URL } from "url";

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
import { logger } from "./logger";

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
  logger.info({ sessionId: session.id, level, message, url, depth }, "crawler log");
}

function sanitizeFilename(url: string): string {
  try {
    const u = new URL(url);
    let p = u.pathname;
    if (!p || p === "/") p = "index";
    p = p.replace(/^\//, "").replace(/\//g, "_").replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!p) p = "index";
    return p;
  } catch {
    return "page_" + Math.random().toString(36).slice(2);
  }
}

function normalizeUrl(rawUrl: string, baseUrl: string): string | null {
  try {
    const u = new URL(rawUrl, baseUrl);
    u.hash = "";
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

async function downloadFile(fileUrl: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const u = new URL(fileUrl);
    const mod = u.protocol === "https:" ? https : http;
    const file = fs.createWriteStream(destPath);
    const req = mod.get(fileUrl, { headers: { "User-Agent": "Mozilla/5.0 WebCrawler" } }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.unlink(destPath, () => {});
        downloadFile(res.headers.location as string, destPath).then(resolve).catch(reject);
        return;
      }
      res.pipe(file);
      file.on("finish", () => file.close(() => resolve()));
    });
    req.on("error", (err) => {
      fs.unlink(destPath, () => {});
      reject(err);
    });
    req.setTimeout(15000, () => {
      req.destroy();
      fs.unlink(destPath, () => {});
      reject(new Error("Timeout downloading " + fileUrl));
    });
  });
}

async function extractLinksAndImages(
  html: string,
  pageUrl: string,
  baseUrl: string
): Promise<{ links: string[]; images: string[] }> {
  const $ = cheerio.load(html);
  const links: string[] = [];
  const images: string[] = [];

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    const full = normalizeUrl(href, pageUrl);
    if (full && isSameDomain(full, baseUrl)) {
      links.push(full);
    }
  });

  $("img[src], img[data-src]").each((_, el) => {
    const src = $(el).attr("src") || $(el).attr("data-src");
    if (!src || src.startsWith("data:")) return;
    const full = normalizeUrl(src, pageUrl);
    if (full) images.push(full);
  });

  $("[style]").each((_, el) => {
    const style = $(el).attr("style") || "";
    const matches = style.matchAll(/url\(['"]?([^'")\s]+)['"]?\)/g);
    for (const m of matches) {
      const full = normalizeUrl(m[1], pageUrl);
      if (full && !full.startsWith("data:")) images.push(full);
    }
  });

  $("source[src], source[srcset]").each((_, el) => {
    const src = $(el).attr("src") || $(el).attr("srcset")?.split(",")[0]?.trim().split(" ")[0];
    if (!src || src.startsWith("data:")) return;
    const full = normalizeUrl(src, pageUrl);
    if (full) images.push(full);
  });

  return { links: [...new Set(links)], images: [...new Set(images)] };
}

function rewriteHtmlForLocal(html: string, pageUrl: string, outputDir: string, imageLocalMap: Map<string, string>): string {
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

  $("img[src], img[data-src]").each((_, el) => {
    const src = $(el).attr("src") || $(el).attr("data-src");
    if (!src || src.startsWith("data:")) return;
    const full = normalizeUrl(src, pageUrl);
    if (full && imageLocalMap.has(full)) {
      const local = path.relative(outputDir, imageLocalMap.get(full)!);
      $(el).attr("src", local);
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

  $("source[src], source[srcset]").each((_, el) => {
    const src = $(el).attr("src");
    if (src && !src.startsWith("data:")) {
      const full = normalizeUrl(src, pageUrl);
      if (full && imageLocalMap.has(full)) {
        $(el).attr("src", path.relative(outputDir, imageLocalMap.get(full)!));
      }
    }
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
  fs.mkdirSync(imagesDir, { recursive: true });

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  try {
    addLog(session, "info", "Launching browser (Chromium headless)...");
    const launchOptions: Parameters<typeof chromium.launch>[0] = {
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    };
    if (NIX_CHROMIUM_EXECUTABLE) {
      addLog(session, "info", `Using Nix Chromium: ${NIX_CHROMIUM_EXECUTABLE}`);
      launchOptions.executablePath = NIX_CHROMIUM_EXECUTABLE;
    }
    browser = await chromium.launch(launchOptions);
    context = await browser.newContext({
      userAgent: "Mozilla/5.0 (compatible; WebCrawler/1.0)",
      viewport: { width: 1280, height: 720 },
    });

    const visited = new Set<string>();
    const imageLocalMap = new Map<string, string>();
    const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];

    addLog(session, "info", `Starting crawl of ${startUrl} with max depth ${maxDepth}`, startUrl, 0);

    while (queue.length > 0 && !signal.aborted) {
      const item = queue.shift()!;
      const { url: currentUrl, depth } = item;

      if (visited.has(currentUrl)) continue;
      if (depth > maxDepth) continue;

      visited.add(currentUrl);

      addLog(session, "info", `Crawling [depth ${depth}]: ${currentUrl}`, currentUrl, depth);

      let html = "";
      let pageLinks: string[] = [];
      let pageImages: string[] = [];

      const pageEntry: PageEntry = {
        url: currentUrl,
        localPath: "",
        depth,
        links: [],
        images: [],
        status: "success",
        error: null,
      };

      try {
        const page = await context.newPage();
        page.setDefaultTimeout(30000);

        await page.goto(currentUrl, { waitUntil: "networkidle", timeout: 30000 });
        await page.waitForTimeout(1500);

        html = await page.content();
        await page.close();

        const extracted = await extractLinksAndImages(html, currentUrl, startUrl);
        pageLinks = extracted.links;
        pageImages = extracted.images;

        session.linksFound += pageLinks.length;
        pageEntry.links = pageLinks;
        pageEntry.images = pageImages;

        if (depth < maxDepth) {
          for (const link of pageLinks) {
            if (!visited.has(link) && isSameDomain(link, startUrl)) {
              queue.push({ url: link, depth: depth + 1 });
            }
          }
        }

        for (const imgUrl of pageImages) {
          if (imageLocalMap.has(imgUrl)) continue;
          try {
            const imgU = new URL(imgUrl);
            const ext = path.extname(imgU.pathname) || ".bin";
            const imgFilename = `img_${Math.random().toString(36).slice(2)}${ext}`;
            const imgPath = path.join(imagesDir, imgFilename);
            await downloadFile(imgUrl, imgPath);
            imageLocalMap.set(imgUrl, imgPath);
            session.imagesDownloaded++;
            addLog(session, "info", `Downloaded image: ${imgFilename}`, imgUrl, depth);
          } catch (imgErr: any) {
            addLog(session, "warn", `Failed to download image: ${imgErr.message}`, imgUrl, depth);
          }
          if (signal.aborted) break;
        }

        const rewritten = rewriteHtmlForLocal(html, currentUrl, outputDir, imageLocalMap);
        const slug = sanitizeFilename(currentUrl);
        const htmlFilename = `${slug}.html`;
        const htmlPath = path.join(outputDir, htmlFilename);
        fs.writeFileSync(htmlPath, rewritten, "utf-8");

        pageEntry.localPath = htmlFilename;
        session.pagesCrawled++;
        addLog(session, "info", `Saved page: ${htmlFilename}`, currentUrl, depth);
      } catch (err: any) {
        pageEntry.status = "error";
        pageEntry.error = err.message;
        addLog(session, "error", `Failed to crawl: ${err.message}`, currentUrl, depth);
      }

      session.pages.push(pageEntry);

      const linkIndex = {
        sessionId,
        baseUrl: startUrl,
        pages: session.pages,
      };
      fs.writeFileSync(path.join(outputDir, "links.json"), JSON.stringify(linkIndex, null, 2), "utf-8");
    }

    if (signal.aborted) {
      addLog(session, "warn", "Crawl stopped by user");
      session.status = "stopped";
    } else {
      addLog(session, "info", `Crawl completed! Pages: ${session.pagesCrawled}, Images: ${session.imagesDownloaded}`);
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
