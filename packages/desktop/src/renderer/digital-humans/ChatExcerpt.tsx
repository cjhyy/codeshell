import React, { useCallback, useSyncExternalStore } from "react";
import type { SessionSummary } from "../../shared/workbench-session";
import { workbenchClient } from "../session-connection";

export function ChatExcerpt({ row, fallback }: { row: SessionSummary; fallback: string }) {
  const client = workbenchClient();
  const entry = row.directory;
  const subscribe = useCallback(
    (notify: () => void) => (entry && client ? client.observe(notify) : () => {}),
    [entry, client],
  );
  const excerpt = useSyncExternalStore(
    subscribe,
    () => entry && client?.cachedReplyExcerpt(entry),
    () => undefined,
  );
  return <>{excerpt || fallback}</>;
}
