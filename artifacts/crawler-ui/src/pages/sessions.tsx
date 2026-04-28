import { useListSessions } from "@workspace/api-client-react";
import { Layout } from "@/components/layout";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SessionStatusBadge } from "@/components/session-status-badge";
import { formatDate, formatDuration } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Link } from "wouter";
import { Eye, ExternalLink } from "lucide-react";

export default function SessionsList() {
  const { data: sessions, isLoading } = useListSessions();

  return (
    <Layout>
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-mono font-bold tracking-tight mb-2">History</h1>
          <p className="text-muted-foreground">Past crawling sessions and their results.</p>
        </div>

        <Card className="border-border">
          <CardContent className="p-0">
            <Table>
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="font-mono w-[120px]">Status</TableHead>
                  <TableHead className="font-mono">URL</TableHead>
                  <TableHead className="font-mono text-right">Pages</TableHead>
                  <TableHead className="font-mono text-right">Images</TableHead>
                  <TableHead className="font-mono text-right">Started</TableHead>
                  <TableHead className="font-mono text-right">Duration</TableHead>
                  <TableHead className="font-mono text-right w-[100px]">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center py-8 text-muted-foreground font-mono">
                      Loading sessions...
                    </TableCell>
                  </TableRow>
                ) : sessions?.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center py-8 text-muted-foreground font-mono">
                      No sessions found.
                    </TableCell>
                  </TableRow>
                ) : (
                  sessions?.map((session) => (
                    <TableRow key={session.id} className="group">
                      <TableCell>
                        <SessionStatusBadge status={session.status} />
                      </TableCell>
                      <TableCell className="font-mono truncate max-w-[300px]">
                        <span title={session.url}>{session.url}</span>
                      </TableCell>
                      <TableCell className="font-mono text-right">{session.pagesCrawled}</TableCell>
                      <TableCell className="font-mono text-right">{session.imagesDownloaded}</TableCell>
                      <TableCell className="font-mono text-right text-muted-foreground text-sm">
                        {formatDate(session.startedAt)}
                      </TableCell>
                      <TableCell className="font-mono text-right text-muted-foreground text-sm">
                        {session.startedAt ? formatDuration(session.startedAt, session.completedAt) : "-"}
                      </TableCell>
                      <TableCell className="text-right">
                        <Link href={`/sessions/${session.id}`} className="no-underline">
                          <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground group-hover:text-primary transition-colors" data-testid={`view-session-${session.id}`}>
                            <Eye className="h-4 w-4" />
                          </Button>
                        </Link>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </Layout>
  );
}
