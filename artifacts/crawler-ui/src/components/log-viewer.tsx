import React, { useEffect, useRef } from "react";
import { LogEntry, LogEntryLevel } from "@workspace/api-client-react";
import { clsx } from "clsx";
import { format } from "date-fns";

export function LogViewer({ logs }: { logs: LogEntry[] }) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [logs]);

  if (!logs || logs.length === 0) {
    return (
      <div className="bg-card border border-border rounded-md h-[400px] flex items-center justify-center text-muted-foreground font-mono text-sm">
        No logs yet.
      </div>
    );
  }

  return (
    <div 
      ref={containerRef}
      className="bg-card border border-border rounded-md h-[400px] overflow-y-auto p-4 font-mono text-xs flex flex-col gap-1"
      data-testid="log-viewer"
    >
      {logs.map((log, i) => (
        <div key={i} className="flex gap-3 hover:bg-secondary/50 py-0.5 px-1 rounded transition-colors group break-words">
          <span className="text-muted-foreground shrink-0 select-none">
            {format(new Date(log.time), "HH:mm:ss.SSS")}
          </span>
          <span 
            className={clsx(
              "shrink-0 uppercase w-12 font-bold select-none",
              log.level === LogEntryLevel.info && "text-primary",
              log.level === LogEntryLevel.warn && "text-yellow-500",
              log.level === LogEntryLevel.error && "text-destructive"
            )}
          >
            {log.level}
          </span>
          <span className={clsx(
            "flex-1",
            log.level === LogEntryLevel.error && "text-destructive font-medium"
          )}>
            {log.message} {log.url ? <span className="text-muted-foreground ml-2 opacity-60 group-hover:opacity-100 transition-opacity">[{log.url}]</span> : null}
          </span>
        </div>
      ))}
    </div>
  );
}
