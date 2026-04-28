import { CrawlSessionStatus } from "@workspace/api-client-react";
import { Badge } from "@/components/ui/badge";
import { Loader2, CheckCircle2, XCircle, AlertCircle, Clock } from "lucide-react";
import { clsx } from "clsx";

export function SessionStatusBadge({ status }: { status: string }) {
  switch (status) {
    case CrawlSessionStatus.running:
      return (
        <Badge variant="outline" className="bg-primary/10 text-primary border-primary/20 gap-1.5 font-mono">
          <Loader2 className="h-3 w-3 animate-spin" />
          RUNNING
        </Badge>
      );
    case CrawlSessionStatus.completed:
      return (
        <Badge variant="outline" className="bg-green-500/10 text-green-500 border-green-500/20 gap-1.5 font-mono">
          <CheckCircle2 className="h-3 w-3" />
          COMPLETED
        </Badge>
      );
    case CrawlSessionStatus.stopped:
      return (
        <Badge variant="outline" className="bg-muted text-muted-foreground border-muted-foreground/20 gap-1.5 font-mono">
          <XCircle className="h-3 w-3" />
          STOPPED
        </Badge>
      );
    case CrawlSessionStatus.error:
      return (
        <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/20 gap-1.5 font-mono">
          <AlertCircle className="h-3 w-3" />
          ERROR
        </Badge>
      );
    case CrawlSessionStatus.pending:
    default:
      return (
        <Badge variant="outline" className="bg-secondary text-secondary-foreground border-secondary/20 gap-1.5 font-mono">
          <Clock className="h-3 w-3" />
          PENDING
        </Badge>
      );
  }
}
