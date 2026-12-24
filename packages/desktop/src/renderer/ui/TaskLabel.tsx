import React from "react";
import type { LucideIcon } from "lucide-react";
import type { Status } from "./StatusDot";

const TONE: Record<Status, string> = {
  idle: "bg-muted text-muted-foreground",
  running: "bg-primary/10 text-primary",
  ok: "bg-status-ok/10 text-status-ok",
  warn: "bg-status-warn/10 text-status-warn",
  err: "bg-status-err/10 text-status-err",
};

/**
 * One piece of background work: a round mark that turns while it runs, what it
 * is for, and a quiet second line. Shared by the conversation and the panel.
 */
export function TaskLabel({
  icon: Icon,
  status,
  title,
  meta,
}: {
  icon: LucideIcon;
  status: Status;
  title: string;
  /** Who does it, how it stands, how long, and its latest activity. */
  meta: ReadonlyArray<React.ReactNode>;
}) {
  const parts = meta.filter(Boolean);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
      <span
        aria-hidden
        data-task-mark={status}
        className={"relative grid size-7 shrink-0 place-items-center rounded-full " + TONE[status]}
      >
        <Icon size={14} />
        {status === "running" && (
          <span className="absolute inset-0 rounded-full border-2 border-primary/15 border-t-primary motion-safe:animate-spin" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-foreground" title={title}>
          {title}
        </span>
        <span className="block truncate text-[11px] tabular-nums text-muted-foreground">
          {parts.map((part, i) => (
            <React.Fragment key={i}>
              {i > 0 && " · "}
              {part}
            </React.Fragment>
          ))}
        </span>
      </span>
    </span>
  );
}
