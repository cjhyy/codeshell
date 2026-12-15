import React from "react";
import type { ApprovalLogSessionView } from "./approvalLogView";
import { SessionLine } from "./ApprovalLogRow";

/**
 * A read-only "needs you" row for a request that is handled where it lives,
 * not on this page: a question answered on its card, and later a browser
 * takeover or a panel authorization. It names the kind, the session (with
 * the session line's own "open session") and what is asked, and offers no
 * decision of its own.
 */
export function PendingNoticeRow({
  kind,
  session,
  title,
  detail,
  note,
  status,
  action,
}: {
  kind: string;
  session: ApprovalLogSessionView | undefined;
  title: string;
  detail?: string;
  /** Where and how it is handled. */
  note: string;
  /** e.g. the time left before it expires. */
  status?: string;
  /** A way to reach where it is handled; never a decision of its own. */
  action?: React.ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">
          {kind}
        </span>
        {session && <SessionLine session={session} pending />}
      </div>
      <div className="min-w-0 rounded-lg border bg-card p-3 text-card-foreground shadow-sm">
        {detail && (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</p>
        )}
        <p className="whitespace-pre-wrap text-sm font-medium [overflow-wrap:anywhere]">{title}</p>
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>{note}</span>
          {status && <span className="tabular-nums">· {status}</span>}
        </p>
        {action && <div className="mt-2">{action}</div>}
      </div>
    </div>
  );
}
