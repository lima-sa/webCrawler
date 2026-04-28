import { useListViewerSessions } from "@workspace/api-client-react";
import { Layout } from "@/components/layout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ExternalLink, Search } from "lucide-react";
import { formatDate } from "@/lib/format";

export default function ViewerList() {
  const { data: sessions, isLoading } = useListViewerSessions();

  return (
    <Layout>
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-mono font-bold tracking-tight mb-2">Saved Sites Viewer</h1>
          <p className="text-muted-foreground">Browse successfully crawled and mirrored sites.</p>
        </div>

        {isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {[1, 2, 3].map(i => (
              <Card key={i} className="animate-pulse bg-muted border-border h-48"></Card>
            ))}
          </div>
        ) : !sessions || sessions.length === 0 ? (
          <div className="text-center py-24 bg-card border border-border rounded-lg border-dashed">
            <Search className="h-12 w-12 text-muted-foreground/30 mx-auto mb-4" />
            <h3 className="font-mono text-lg font-medium">No saved sites available</h3>
            <p className="text-muted-foreground mt-2">Complete a crawl session to view it here.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {sessions.map(session => (
              <Card key={session.id} className="bg-card border-border hover:border-primary/50 transition-colors group">
                <CardHeader>
                  <CardTitle className="font-mono truncate" title={session.url}>{session.url}</CardTitle>
                  <CardDescription className="font-mono text-xs">
                    {formatDate(session.completedAt)}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="flex gap-4 mb-6 text-sm font-mono text-muted-foreground">
                    <div>
                      <span className="text-foreground font-bold">{session.pagesCrawled}</span> pages
                    </div>
                    <div>
                      <span className="text-foreground font-bold">{session.imagesDownloaded}</span> images
                    </div>
                  </div>
                  
                  <a href={`/api/viewer/site/${session.id}`} target="_blank" rel="noopener noreferrer" className="block">
                    <Button className="w-full gap-2 font-mono group-hover:bg-primary group-hover:text-primary-foreground transition-colors" variant="secondary" data-testid={`open-site-${session.id}`}>
                      OPEN SAVED SITE
                      <ExternalLink className="h-4 w-4" />
                    </Button>
                  </a>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>
    </Layout>
  );
}
