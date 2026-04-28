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

router.get("/viewer/site/:sessionId/{*splat}", async (req, res, next): Promise<void> => {
  const sessionId = Array.isArray(req.params.sessionId) ? req.params.sessionId[0] : req.params.sessionId;
  // Derive outputDir from convention — works even after server restart (no in-memory session needed)
  const session = getSession(sessionId);
  const outputDir = session?.outputDir ?? path.join(os.homedir(), "crawled-sites", sessionId);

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
      res.sendFile(indexPath);
      return;
    }
    const allHtml = fs.readdirSync(outputDir).filter((f) => f.endsWith(".html"));
    if (allHtml.length > 0) {
      res.sendFile(path.join(outputDir, allHtml[0]));
      return;
    }
    res.status(404).json({ error: "File not found" });
    return;
  }

  res.sendFile(filePath);
});

router.get("/viewer/site/:sessionId", async (req, res): Promise<void> => {
  const sessionId = Array.isArray(req.params.sessionId) ? req.params.sessionId[0] : req.params.sessionId;
  const session = getSession(sessionId);
  const outputDir = session?.outputDir ?? path.join(os.homedir(), "crawled-sites", sessionId);

  if (!fs.existsSync(outputDir)) {
    res.status(404).json({ error: "Output directory not found" });
    return;
  }

  const indexPath = path.join(outputDir, "index.html");
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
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
