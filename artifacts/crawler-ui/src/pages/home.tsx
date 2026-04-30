import { useState } from "react";
import { Link } from "wouter";
import { Layout } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { LogViewer } from "@/components/log-viewer";
import { SessionStatusBadge } from "@/components/session-status-badge";
import { useStartCrawl, useStopCrawl, useGetSession, getGetSessionQueryKey, CrawlSessionStatus } from "@workspace/api-client-react";
import { Play, Square, Activity, Database, Link as LinkIcon, Image as ImageIcon, ExternalLink, Copy, Check } from "lucide-react";
import { formatDuration } from "@/lib/format";

export default function Home() {
  const [url, setUrl] = useState("");
  const [depth, setDepth] = useState("5");
  const [outputDir, setOutputDir] = useState("");
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const startMutation = useStartCrawl();
  const stopMutation = useStopCrawl();

  const isRunning = activeSessionId != null;

  const { data: sessionData } = useGetSession(activeSessionId!, {
    query: {
      enabled: isRunning,
      queryKey: getGetSessionQueryKey(activeSessionId!),
      refetchInterval: (query) => {
        if (!query.state.data) return 1500;
        const status = query.state.data.status;
        return (status === CrawlSessionStatus.running || status === CrawlSessionStatus.pending) ? 1500 : false;
      }
    }
  });

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url) return;

    startMutation.mutate({ data: {
      url,
      depth: parseInt(depth, 10),
      outputDir: outputDir.trim() || undefined,
    } }, {
      onSuccess: (data) => {
        setActiveSessionId(data.id);
      }
    });
  };

  const handleStop = () => {
    if (!activeSessionId) return;
    stopMutation.mutate({ sessionId: activeSessionId });
  };

  const isActiveSessionRunning = sessionData?.status === CrawlSessionStatus.running || sessionData?.status === CrawlSessionStatus.pending;
  const isComplete = sessionData?.status === CrawlSessionStatus.completed || sessionData?.status === CrawlSessionStatus.stopped || sessionData?.status === CrawlSessionStatus.error;

  const viewerUrl = activeSessionId
    ? `${window.location.origin}/api/viewer/site/${activeSessionId}`
    : null;

  const handleCopy = () => {
    if (!viewerUrl) return;
    navigator.clipboard.writeText(viewerUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <Layout>
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-mono font-bold tracking-tight mb-2">New Crawl</h1>
          <p className="text-muted-foreground">Start a new crawling session to mirror a website.</p>
        </div>

        <Card className="border-primary/20 bg-card">
          <CardContent className="p-6">
            <form onSubmit={handleStart} className="space-y-4">
              <div className="flex gap-4 items-end">
                <div className="flex-1 space-y-2">
                  <Label htmlFor="url" className="font-mono">Target URL</Label>
                  <Input 
                    id="url" 
                    value={url} 
                    onChange={e => setUrl(e.target.value)} 
                    placeholder="https://example.com"
                    className="font-mono bg-background"
                    disabled={isActiveSessionRunning}
                    data-testid="input-url"
                    required
                    type="url"
                  />
                </div>
                <div className="w-24 space-y-2">
                  <Label htmlFor="depth" className="font-mono">Depth</Label>
                  <Input 
                    id="depth" 
                    type="number" 
                    min="1" 
                    max="10" 
                    value={depth} 
                    onChange={e => setDepth(e.target.value)} 
                    className="font-mono bg-background text-center"
                    disabled={isActiveSessionRunning}
                    data-testid="input-depth"
                  />
                </div>
                <div className="w-32">
                  {isActiveSessionRunning ? (
                    <Button 
                      type="button" 
                      variant="destructive" 
                      className="w-full gap-2 font-mono" 
                      onClick={handleStop}
                      disabled={stopMutation.isPending}
                      data-testid="button-stop"
                    >
                      <Square className="h-4 w-4" fill="currentColor" />
                      STOP
                    </Button>
                  ) : (
                    <Button 
                      type="submit" 
                      className="w-full gap-2 font-mono"
                      disabled={startMutation.isPending || !url}
                      data-testid="button-start"
                    >
                      <Play className="h-4 w-4" fill="currentColor" />
                      START
                    </Button>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="output-dir" className="font-mono">Output Folder (optional)</Label>
                <Input 
                  id="output-dir" 
                  type="text"
                  value={outputDir}
                  onChange={e => setOutputDir(e.target.value)}
                  placeholder="C:\\Users\\<you>\\crawled-sites\\my-session"
                  className="font-mono bg-background"
                  disabled={isActiveSessionRunning}
                  data-testid="input-output-dir"
                />
                <p className="text-xs text-muted-foreground font-mono">
                  If empty, default folder is used automatically.
                </p>
              </div>
            </form>
          </CardContent>
        </Card>

        {activeSessionId && sessionData && (
          <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <Card className="bg-card">
                <CardContent className="p-4 flex flex-col justify-between h-full">
                  <p className="text-sm font-mono text-muted-foreground mb-2">Status</p>
                  <div><SessionStatusBadge status={sessionData.status} /></div>
                  <p className="text-xs text-muted-foreground mt-4 font-mono">
                    Time: {sessionData.startedAt ? formatDuration(sessionData.startedAt, sessionData.completedAt || new Date().toISOString()) : '-'}
                  </p>
                </CardContent>
              </Card>

              <Card className="bg-card">
                <CardContent className="p-4 flex items-center justify-between">
                  <div>
                    <p className="text-sm font-mono text-muted-foreground mb-1">Pages Crawled</p>
                    <p className="text-3xl font-mono font-bold" data-testid="stat-pages">{sessionData.pagesCrawled || 0}</p>
                  </div>
                  <Database className="h-8 w-8 text-primary/40" />
                </CardContent>
              </Card>

              <Card className="bg-card">
                <CardContent className="p-4 flex items-center justify-between">
                  <div>
                    <p className="text-sm font-mono text-muted-foreground mb-1">Images Downloaded</p>
                    <p className="text-3xl font-mono font-bold" data-testid="stat-images">{sessionData.imagesDownloaded || 0}</p>
                  </div>
                  <ImageIcon className="h-8 w-8 text-primary/40" />
                </CardContent>
              </Card>

              <Card className="bg-card">
                <CardContent className="p-4 flex items-center justify-between">
                  <div>
                    <p className="text-sm font-mono text-muted-foreground mb-1">Links Found</p>
                    <p className="text-3xl font-mono font-bold" data-testid="stat-links">{sessionData.linksFound || 0}</p>
                  </div>
                  <LinkIcon className="h-8 w-8 text-primary/40" />
                </CardContent>
              </Card>
            </div>

            <Card className="border-border">
              <CardHeader className="py-4 border-b border-border bg-muted/20">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-sm font-mono flex items-center gap-2">
                    <Activity className="h-4 w-4 text-primary" /> 
                    Live Log Stream
                  </CardTitle>
                  {isComplete && (
                    <div className="flex gap-2">
                      <Link href={`/sessions/${activeSessionId}`} className="no-underline">
                        <Button variant="outline" size="sm" className="font-mono text-xs" data-testid="link-view-details">
                          VIEW DETAILS
                        </Button>
                      </Link>
                      <a href={`/api/viewer/site/${activeSessionId}`} target="_blank" rel="noopener noreferrer">
                        <Button variant="outline" size="sm" className="font-mono text-xs" data-testid="link-open-site">
                          OPEN SAVED SITE
                        </Button>
                      </a>
                    </div>
                  )}
                </div>
              </CardHeader>
              <CardContent className="p-0">
                <LogViewer logs={sessionData.log || []} />
              </CardContent>
            </Card>

            {viewerUrl && (
              <Card className="border-primary/30 bg-card">
                <CardContent className="p-4">
                  <p className="text-xs font-mono text-muted-foreground mb-2 flex items-center gap-1">
                    <ExternalLink className="h-3 w-3" />
                    Ссылка для открытия в новой вкладке
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 text-sm font-mono bg-muted px-3 py-2 rounded border border-border truncate text-primary">
                      {viewerUrl}
                    </code>
                    <Button
                      variant="outline"
                      size="sm"
                      className="font-mono text-xs shrink-0 gap-1"
                      onClick={handleCopy}
                      title="Копировать ссылку"
                    >
                      {copied ? <Check className="h-3 w-3 text-green-500" /> : <Copy className="h-3 w-3" />}
                      {copied ? "COPIED" : "COPY"}
                    </Button>
                    <a href={viewerUrl} target="_blank" rel="noopener noreferrer">
                      <Button
                        variant="default"
                        size="sm"
                        className="font-mono text-xs shrink-0 gap-1"
                        disabled={!isComplete}
                        title={isComplete ? "Открыть сохранённый сайт" : "Дождитесь завершения краулинга"}
                      >
                        <ExternalLink className="h-3 w-3" />
                        OPEN
                      </Button>
                    </a>
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        )}
      </div>
    </Layout>
  );
}
