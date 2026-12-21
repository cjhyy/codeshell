import { useState, useSyncExternalStore } from "react";
import { workbenchDirectory } from "../workbenchDirectory";
import { fromSettingsPermissionMode, type PermissionMode } from "../chat/PermissionPill";
import type { SessionIndex } from "../transcripts";
import { sessionRowModel } from "./sessionModelRoute";

type Values<T> = Record<string, T>;
function choices(indices: Record<string, SessionIndex>) {
  const permission: Values<PermissionMode> = {},
    model: Values<string> = {};
  const registered = new Set<string>();
  for (const [project, index] of Object.entries(indices))
    for (const row of index.sessions) {
      const effective = row.directory?.effective;
      if (!effective) continue;
      const key = project + "::" + row.id;
      registered.add(key);
      if (effective.permission) permission[key] = fromSettingsPermissionMode(effective.permission);
      const hostModel = sessionRowModel(row.directory);
      if (hostModel) model[key] = hostModel;
    }
  return { permission, model, registered };
}

/** Only edits that haven't reached a Host row yet belong to this window. */
export function useBucketOverrides() {
  const snapshot = useSyncExternalStore(workbenchDirectory.subscribe, workbenchDirectory.snapshot);
  const [last, setLast] = useState(() => ({ snapshot, ...choices(snapshot) }));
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
