import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { MobilePermissionModeSnapshotEntry } from "../../shared/mobile-remote";
import { workbenchDirectory } from "../workbenchDirectory";
import { fromSettingsPermissionMode, type PermissionMode } from "../chat/PermissionPill";
import type { SessionIndex } from "../transcripts";
import { sessionRowModel } from "./sessionModelRoute";

type Values<T> = Record<string, T>;
function choices(indices: Record<string, SessionIndex>) {
  const permission: Values<PermissionMode> = {},
    model: Values<string> = {};
  const registered = new Set<string>();
  const mobile: MobilePermissionModeSnapshotEntry[] = [];
  for (const [project, index] of Object.entries(indices))
    for (const row of index.sessions) {
      const effective = row.directory?.effective;
      if (!effective) continue;
      const key = project + "::" + row.id;
      registered.add(key);
      if (effective.permission) permission[key] = fromSettingsPermissionMode(effective.permission);
      // Only publish the authorized directory, never an optimistic window edit,
      // draft, unsupported mode or an archived Session.
      const mode = effective.permission;
      if (
        !row.archived &&
        !row.pendingFirstRun &&
        row.directory?.archivedAt === undefined &&
        row.directory?.sessionId === row.id &&
        (mode === "default" || mode === "acceptEdits" || mode === "bypassPermissions")
      )
        mobile.push({ sessionId: row.id, mode });
      const hostModel = sessionRowModel(row.directory);
      if (hostModel) model[key] = hostModel;
    }
  return { permission, model, registered, mobile };
}

/** Only edits that haven't reached a Host row yet belong to this window. */
export function useBucketOverrides(
  publish?: (entries: MobilePermissionModeSnapshotEntry[]) => Promise<boolean>,
) {
  const snapshot = useSyncExternalStore(workbenchDirectory.subscribe, workbenchDirectory.snapshot);
  const [last, setLast] = useState(() => ({ snapshot, ...choices(snapshot) }));
  // Progress, titles and ordering change far more often than permissions.
  const sent = useRef<Map<string, string> | undefined>(undefined);
  useEffect(() => {
    if (!publish) return;
    const previous = sent.current;
    if (
      previous?.size === last.mobile.length &&
      last.mobile.every(({ sessionId, mode }) => previous.get(sessionId) === mode)
    )
      return;
    const current = new Map(last.mobile.map(({ sessionId, mode }) => [sessionId, mode]));
    sent.current = current;
    void publish(last.mobile).catch((error) => {
      if (sent.current === current) sent.current = undefined;
      window.codeshell.log("mobile.permissionModes.update.failed", { error: String(error) });
    });
  }, [last.mobile, publish]);
  const [permissionOverrides, setPermissionOverrides] = useState(last.permission);
  const [modelOverrides, setModelOverrides] = useState(last.model);
  const [goalOverrides, setGoalOverrides] = useState<Values<boolean>>({});
  if (last.snapshot !== snapshot) {
    const next = choices(snapshot);
    const keys = new Set([...last.registered, ...next.registered]);
    function merge<T>(current: Values<T>, before: Values<T>, after: Values<T>) {
      const merged = { ...current };
      for (const k of keys) {
        if (!next.registered.has(k)) delete merged[k];
        else if (!last.registered.has(k) || before[k] !== after[k]) {
          if (after[k] === undefined) delete merged[k];
          else merged[k] = after[k]!;
        }
      }
      return merged;
    }
    setLast({ snapshot, ...next });
    setPermissionOverrides(merge(permissionOverrides, last.permission, next.permission));
    setModelOverrides(merge(modelOverrides, last.model, next.model));
    setGoalOverrides(
      Object.fromEntries(
        Object.entries(goalOverrides).filter(
          ([k]) => !last.registered.has(k) || next.registered.has(k),
        ),
      ),
    );
  }
  return {
    permissionOverrides,
    setPermissionOverrides,
    modelOverrides,
    setModelOverrides,
    goalOverrides,
    setGoalOverrides,
  };
}
