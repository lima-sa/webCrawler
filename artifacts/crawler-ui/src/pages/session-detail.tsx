import { useParams, Link } from "wouter";
import { useGetSession, useGetSessionLinks, getGetSessionQueryKey, getGetSessionLinksQueryKey } from "@workspace/api-client-react";
import { Layout } from "@/components/layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SessionStatusBadge } from "@/components/session-status-badge";
import { LogViewer } from "@/components/log-viewer";
import { formatDate, formatDuration } from "@/lib/format";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ArrowLeft, TerminalSquare, FileText, CheckCircle2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

export default function SessionDetail() {
  const { id } = useParams<{ id: string }>();
  const { data: session, isLoading: sessionLoading } = useGetSession(id || "", { query: { enabled: !!id, queryKey: getGetSessionQueryKey(id || "") } });
  const { data: linkIndex, isLoading: linksLoading } = useGetSessionLinks(id || "", { query: { enabled: !!id, queryKey: getGetSessionLinksQueryKey(id || "") } });

  if (sessionLoading) {
    return (
      <Layout>
        <div className="animate-pulse space-y-6">
          <div className="h-8 w-64 bg-muted rounded"></div>
          <div className="h-32 bg-muted rounded"></div>
        </div>
      </Layout>
    );
  }

  if (!session) {
    return (
      <Layout>
        <div className="text-center py-12">
          <p className="text-muted-foreground font-mono">Session not found.</p>
          <Link href="/sessions" className="mt-4 inline-block">
            <Button variant="outline" className="font-mono">BACK TO HISTORY</Button>
          </Link>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="space-y-6">
        <div className="flex items-center gap-4">
          <Link href="/sessions">
            <Button variant="ghost" size="icon" className="h-8 w-8">
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <h1 className="text-2xl font-mono font-bold tracking-tight truncate flex-1">
            Session {session.id.slice(0, 8)}
          </h1>
          <SessionStatusBadge status={session.status} />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <Card>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground font-mono mb-1">Target URL</p>
              <p className="text-sm font-medium truncate" title={session.url}>{session.url}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground font-mono mb-1">Duration</p>
              <p className="text-sm font-medium">{session.startedAt ? formatDuration(session.startedAt, session.completedAt) : "-"}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground font-mono mb-1">Started At</p>
              <p className="text-sm font-medium">{formatDate(session.startedAt)}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground font-mono mb-1">Depth Limit</p>
              <p className="text-sm font-medium">{session.depth}</p>
            </CardContent>
          </Card>
        </div>

        <Tabs defaultValue="logs" className="w-full">
          <TabsList className="bg-card border border-border w-full justify-start rounded-md h-12 p-1">
            <TabsTrigger value="logs" className="font-mono data-[state=active]:bg-primary/20 data-[state=active]:text-primary gap-2">
              <TerminalSquare className="h-4 w-4" />
              LOGS
            </TabsTrigger>
            <TabsTrigger value="pages" className="font-mono data-[state=active]:bg-primary/20 data-[state=active]:text-primary gap-2">
              <FileText className="h-4 w-4" />
              PAGES CRAWLED
              <Badge variant="secondary" className="ml-2 bg-background">{session.pagesCrawled}</Badge>
            </TabsTrigger>
          </TabsList>
          
          <TabsContent value="logs" className="mt-4">
            <Card className="border-border">
              <CardContent className="p-0">
                <LogViewer logs={session.log || []} />
              </CardContent>
            </Card>
          </TabsContent>
          
          <TabsContent value="pages" className="mt-4">
            <Card className="border-border">
              <CardContent className="p-0">
                {linksLoading ? (
                  <div className="p-8 text-center text-muted-foreground font-mono">Loading pages...</div>
                ) : !linkIndex?.pages || linkIndex.pages.length === 0 ? (
                  <div className="p-8 text-center text-muted-foreground font-mono">No pages crawled yet.</div>
                ) : (
                  <div className="max-h-[600px] overflow-y-auto">
                    <Table>
                      <TableHeader className="bg-muted/50 sticky top-0 backdrop-blur-md">
                        <TableRow>
                          <TableHead className="font-mono w-[100px]">Status</TableHead>
                          <TableHead className="font-mono">URL</TableHead>
                          <TableHead className="font-mono">Local Path</TableHead>
                          <TableHead className="font-mono text-right">Depth</TableHead>
                          <TableHead className="font-mono text-right">Links</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {linkIndex.pages.map((page, i) => (
                          <TableRow key={i}>
                            <TableCell>
                              {page.status === 'success' ? (
                                <CheckCircle2 className="h-4 w-4 text-green-500" />
                              ) : (
                                <span title={page.error || "Error"}><XCircle className="h-4 w-4 text-destructive" /></span>
                              )}
                            </TableCell>
                            <TableCell className="font-mono text-xs truncate max-w-[250px]" title={page.url}>
                              {page.url}
                            </TableCell>
                            <TableCell className="font-mono text-xs text-muted-foreground truncate max-w-[200px]" title={page.localPath}>
                              {page.localPath}
                            </TableCell>
                            <TableCell className="font-mono text-right">{page.depth}</TableCell>
                            <TableCell className="font-mono text-right">{page.links?.length || 0}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}
