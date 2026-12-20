import { useCallback, useSyncExternalStore } from "react";
import { useWorkbenchOverview } from "../app/useWorkbenchOverview";
import type { CloudProjectRuntimeView } from "./useCloudProjectRuntime";

/** Search matches in the selected cloud Session, counted from its v3 items. */
export function useCloudMatchCount(runtime: CloudProjectRuntimeView | null, search: string) {
  const client = runtime?.client;
  const sessionId = runtime?.remoteSessionId ?? null;
  const observe = useCallback(
    (notify: () => void) => client?.observe(notify) ?? (() => {}),
    [client],
  );
  const projectId = useSyncExternalStore(observe, () =>
    client && sessionId && client.selectedSessionId === sessionId
      ? client.current?.state.session?.projectId
      : undefined,
  );
  return useWorkbenchOverview(client, sessionId, projectId, search)?.matches ?? 0;
}
