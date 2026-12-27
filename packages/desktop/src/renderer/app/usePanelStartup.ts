import { useEffect, useReducer, useRef } from "react";
import type { PanelBucketState } from "./appUtils";
import { getEnabledPanelEntries } from "../panels/PanelRegistry";
import { addStartupPanels, firstStartupPanel, panelOpensOnStartup } from "../panels/panelStartup";

function startupKinds(projectPath: string) {
  const preferred = firstStartupPanel(projectPath);
  const kinds: string[] = [];
  for (const entry of getEnabledPanelEntries({
    projectPath,
    cwd: projectPath,
    engineSessionId: null,
  })) {
    if (
      entry.owner.kind !== "panel-app" ||
      entry.internalOnly ||
      !panelOpensOnStartup(projectPath, entry.owner.appId)
    )
      continue;
    if (entry.owner.appId === preferred) kinds.unshift(entry.key);
    else kinds.push(entry.key);
  }
  return kinds;
}

/** Restore the chosen tabs once per local project and window, only into an existing conversation. */
export function usePanelStartup(
  projectPath: string | null,
  bucket: string,
  ready: boolean,
  updatePanelBucket: (key: string, change: (state: PanelBucketState) => PanelBucketState) => void,
  catalogError?: string | null,
) {
  const visited = useRef(new Set<string>());
  const [trustDecision, recheckTrust] = useReducer((revision: number) => revision + 1, 0);
  useEffect(() => {
    if (!ready || !projectPath || visited.current.has(projectPath)) return;
    const selected = startupKinds(projectPath);
    if (!selected.length) {
      // A partial catalog may be missing this project. Retry when discovery recovers.
      if (!catalogError) visited.current.add(projectPath);
      return;
    }
    let current = true;
    void window.codeshell
      .getTrust(projectPath)
      .then((trust) => {
        if (!current || trust !== "trusted") return;
        visited.current.add(projectPath);
        // Re-check the current catalog and preference after the asynchronous trust read.
        const kinds = startupKinds(projectPath).filter((kind) => selected.includes(kind));
        if (kinds.length) updatePanelBucket(bucket, (state) => addStartupPanels(state, kinds));
      })
      .catch(() => {
        // A failed trust read must never open a panel.
      });
    return () => {
      current = false;
    };
  }, [projectPath, bucket, ready, updatePanelBucket, catalogError, trustDecision]);

  // The first trust dialog can resolve after both the conversation and the
  // catalog. Retry that deferred read, still letting Main decide access.
  return (level: "trusted" | "untrusted") => {
    if (level === "trusted") recheckTrust();
  };
}
