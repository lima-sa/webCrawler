import { format, formatDistanceToNow } from "date-fns";

export function formatDate(dateString: string | null | undefined): string {
  if (!dateString) return "N/A";
  try {
    return format(new Date(dateString), "MMM d, yyyy HH:mm:ss");
  } catch (e) {
    return "Invalid date";
  }
}

export function formatTimeAgo(dateString: string | null | undefined): string {
  if (!dateString) return "N/A";
  try {
    return formatDistanceToNow(new Date(dateString), { addSuffix: true });
  } catch (e) {
    return "Invalid date";
  }
}

export function formatDuration(start: string, end: string | null | undefined): string {
  if (!start || !end) return "-";
  try {
    const ms = new Date(end).getTime() - new Date(start).getTime();
    if (ms < 1000) return `${ms}ms`;
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    const remSec = sec % 60;
    return `${min}m ${remSec}s`;
  } catch (e) {
    return "-";
  }
}
