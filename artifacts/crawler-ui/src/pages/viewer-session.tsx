import { useParams, useLocation } from "wouter";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, RotateCcw, ExternalLink, Maximize2 } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function ViewerSession() {
  const { id } = useParams<{ id: string }>();
  const [, navigate] = useLocation();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "reloading">("loading");

  const viewerSrc = `/api/viewer/site/${id}/`;

  useEffect(() => {
    if (!id) return;
    const iframe = iframeRef.current;
    if (!iframe) return;

    let guardTimer: ReturnType<typeof setInterval> | null = null;

    const onLoad = () => {
      setStatus("ready");
      try {
        const loc = iframe.contentWindow?.location;
        if (loc && !loc.pathname.startsWith(`/api/viewer/site/${id}`)) {
          // iframe navigated away (e.g. lusion.co JS redirected to /)
          // Reset it back to the saved site
          setStatus("reloading");
          iframe.src = viewerSrc;
        }
      } catch {
        // cross-origin guard (shouldn't happen since same origin, but be safe)
        iframe.src = viewerSrc;
      }
    };

    iframe.addEventListener("load", onLoad);

    // Periodic guard: poll every 500ms in case the load event fires before we can read location
    guardTimer = setInterval(() => {
      try {
        const loc = iframe.contentWindow?.location;
        if (loc && !loc.pathname.startsWith(`/api/viewer/site/${id}`)) {
          iframe.src = viewerSrc;
          setStatus("reloading");
        }
      } catch {}
    }, 500);

    return () => {
      iframe.removeEventListener("load", onLoad);
      if (guardTimer) clearInterval(guardTimer);
    };
  }, [id, reloadKey]);

  const handleReload = () => {
    setStatus("loading");
    setReloadKey(k => k + 1);
  };

  const handleOpenExternal = () => {
    window.open(viewerSrc, "_blank", "noopener,noreferrer");
  };

  if (!id) {
    return (
      <div className="flex items-center justify-center h-screen bg-background text-muted-foreground font-mono">
        No session ID provided.
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen bg-background">
      {/* Toolbar */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-card flex-shrink-0">
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          onClick={() => navigate(`/sessions/${id}`)}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>

        <div className="flex-1 bg-background border border-border rounded px-3 py-1 font-mono text-xs text-muted-foreground truncate select-all">
          {viewerSrc}
        </div>

        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          onClick={handleReload}
          title="Reload saved site"
        >
          <RotateCcw className={`h-4 w-4 ${status === "loading" || status === "reloading" ? "animate-spin" : ""}`} />
        </Button>

        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          onClick={handleOpenExternal}
          title="Open in new tab"
        >
          <ExternalLink className="h-4 w-4" />
        </Button>
      </div>

      {/* Iframe */}
      <iframe
        key={reloadKey}
        ref={iframeRef}
        src={viewerSrc}
        title="Saved site viewer"
        className="flex-1 w-full border-none"
        onLoad={() => setStatus("ready")}
        allow="autoplay; fullscreen; pointer-lock"
        referrerPolicy="no-referrer"
      />
    </div>
  );
}
