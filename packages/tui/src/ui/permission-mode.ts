import type { PermissionMode } from "@cjhyy/code-shell-core";
import type { LocalSession } from "@cjhyy/code-shell-session-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { readPermissionMode, switchPermissionMode } from "../cli/terminal-permission.js";

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  if (mode === "plan") return "acceptEdits";
  if (mode === "acceptEdits") return "bypassPermissions";
  return "plan";
}

export function usePermissionMode(client: LocalSession, sessionId?: string) {
  const [confirmed, setConfirmed] = useState<{ id?: string; mode?: PermissionMode }>();
  const epoch = useRef(0);
  const changing = useRef(false);
  const refresh = useCallback(async () => {
    const owner = ++epoch.current;
    const mode = await readPermissionMode(client, sessionId).catch(() => undefined);
    if (owner === epoch.current) setConfirmed({ id: sessionId, mode });
  }, [client, sessionId]);
  useEffect(() => {
    void refresh();
    return () => {
      epoch.current++;
    };
  }, [refresh]);
  const change = useCallback(
    async (mode: PermissionMode) => {
      if (changing.current) throw Error("A permission change is already in progress.");
      const owner = ++epoch.current;
      changing.current = true;
      try {
        const current = await switchPermissionMode(client, sessionId, mode);
        if (owner === epoch.current) setConfirmed({ id: sessionId, mode: current });
        return current;
      } catch (error) {
        if (owner === epoch.current) await refresh();
        throw error;
      } finally {
        changing.current = false;
      }
    },
    [client, sessionId, refresh],
  );
  return { mode: confirmed?.id === sessionId ? confirmed?.mode : undefined, change };
}
